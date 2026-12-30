import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { QuestionDoc, ContentBlock } from "@/types/game";
import { getCurriculumConstraintPrompt } from "@/lib/syllabus";
import {
  verifyGmAuthorization,
  type GmAuthCheckResult,
} from "@/lib/server/verifyGmRequest";

// Extract all image URLs from a QuestionDoc (prompt and choices)
function extractImageUrls(question: QuestionDoc): string[] {
  const urls: string[] = [];

  if (question.promptContent) {
    question.promptContent.forEach((block) => {
      if (block.type === "image" && block.value) urls.push(block.value);
    });
  }

  if (question.promptImageUrl) {
    urls.push(question.promptImageUrl);
  }
  if (question.imageUrl) {
    urls.push(question.imageUrl);
  }

  if (question.choicesContent) {
    question.choicesContent.forEach((c) => {
      c.content?.forEach((block) => {
        if (block.type === "image" && block.value) urls.push(block.value);
      });
    });
  }

  if (question.choices) {
    question.choices.forEach((c) => {
      const match = c.match(/!\[.*?\]\((.*?)\)/);
      if (match && match[1]) urls.push(match[1]);
    });
  }

  return Array.from(new Set(urls.filter(Boolean)));
}

function isSafeExternalImageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host === "169.254.169.254" ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function contentBlocksToText(blocks?: ContentBlock[]): string {
  if (!blocks || !Array.isArray(blocks)) return "";
  return blocks
    .map((b) => {
      if (b.type === "latex") return `$${b.value}$`;
      if (b.type === "image") return `[Image: ${b.value}]`;
      return b.value;
    })
    .join(" ");
}

export interface SolveHandlerDeps {
  authorize?: (authHeader: string | null) => Promise<GmAuthCheckResult>;
  getServerApiKey?: () => string | undefined;
  createAiClient?: (apiKey: string) => {
    models: {
      generateContentStream: (args: {
        model: string;
        contents: unknown;
        config: unknown;
      }) => Promise<
        AsyncIterable<{
          candidates?: Array<{
            finishReason?: string;
            content?: { parts?: Array<{ thought?: boolean; text?: string }> };
          }>;
          text?: string;
        }>
      >;
    };
  };
  fetchImage?: typeof fetch;
}

const CANDIDATE_MODELS: Array<{
  name: string;
  thinkingConfig?: { thinkingLevel: ThinkingLevel };
}> = [
  {
    name: "gemini-3.8-flash",
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
  },
  {
    name: "gemini-flash-latest",
    thinkingConfig: undefined,
  },
  {
    name: "gemini-3.1-flash-lite",
    thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
  },
];

export function createSolvePostHandler(deps: SolveHandlerDeps = {}) {
  const authorize = deps.authorize ?? ((authHeader) => verifyGmAuthorization(authHeader));
  const getServerApiKey =
    deps.getServerApiKey ??
    (() => (process.env.CUSTOM_GEMINI_API_KEY || process.env.GEMINI_API_KEY || "").trim() || undefined);
  const createAiClient =
    deps.createAiClient ??
    ((apiKey: string) =>
      new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      }) as unknown as ReturnType<NonNullable<SolveHandlerDeps["createAiClient"]>>);
  const fetchImage = deps.fetchImage ?? fetch;

  return async function POST(req: NextRequest | Request) {
    // 1. Server-side GM authentication & authorization BEFORE parsing body, fetching images, or calling Gemini.
    const authResult = await authorize(req.headers.get("authorization"));
    if (!authResult.ok) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    try {
      const body = await req.json();
      const { questionId, questionData: clientQuestionData, forceRefresh, locationOrder } = body ?? {};
      const reqLocationOrder =
        typeof locationOrder === "number" && !Number.isNaN(locationOrder) && locationOrder > 0
          ? Math.round(locationOrder)
          : null;

      if (!questionId && !clientQuestionData) {
        return NextResponse.json({ error: "questionId or questionData is required" }, { status: 400 });
      }

      const startTime = Date.now();
      const questionData: QuestionDoc | null = clientQuestionData || null;

      if (!questionData) {
        return NextResponse.json({ error: "Question details could not be found" }, { status: 404 });
      }

      // 2. Priority 1: GM's manual solutionText ALWAYS overrides everything when not force-refreshing
      if (questionData.solutionText && questionData.solutionText.trim() && !forceRefresh) {
        return NextResponse.json({
          source: "gm",
          solutionText: questionData.solutionText.trim(),
          solutionUrl: questionData.solutionUrl || null,
          verifiedCorrectIndex: questionData.correctIndex ?? 0,
          isDiscrepancy: false,
          model: null,
          cached: true,
        });
      }

      // 3. Priority 2: Return cached AI solution if it exists and not force-refreshing
      const cachedLocationOrder = questionData.aiSolution?.locationOrder ?? null;
      if (
        questionData.aiSolution &&
        questionData.aiSolution.text &&
        questionData.aiSolution.text.trim() &&
        !forceRefresh
      ) {
        return NextResponse.json({
          source: "cached_ai",
          solutionText: questionData.aiSolution.text.trim(),
          solutionUrl: questionData.solutionUrl || null,
          verifiedCorrectIndex: questionData.aiSolution.verifiedCorrectIndex ?? questionData.correctIndex,
          isDiscrepancy: !!questionData.aiSolution.isDiscrepancy,
          discrepancyNote: questionData.aiSolution.discrepancyNote || null,
          generatedAt: questionData.aiSolution.generatedAt,
          model: questionData.aiSolution.model || null,
          locationOrder: cachedLocationOrder,
          cached: true,
        });
      }

      // 4. Server-only Gemini API key (NEVER accept client-supplied API keys from headers or body)
      const apiKey = getServerApiKey();
      if (!apiKey) {
        return NextResponse.json(
          {
            error: "Server Gemini API key is not configured.",
            needsApiKey: true,
          },
          { status: 500 }
        );
      }

      const ai = createAiClient(apiKey);

      const promptText = questionData.promptContent
        ? contentBlocksToText(questionData.promptContent)
        : questionData.promptText || questionData.promptLatex || "Untitled Question";

      const choicesTexts: string[] = [];
      if (questionData.choicesContent && questionData.choicesContent.length > 0) {
        questionData.choicesContent.forEach((c, idx) => {
          choicesTexts.push(`Option ${String.fromCharCode(65 + idx)}: ${contentBlocksToText(c.content)}`);
        });
      } else if (questionData.choices && questionData.choices.length > 0) {
        questionData.choices.forEach((c, idx) => {
          choicesTexts.push(`Option ${String.fromCharCode(65 + idx)}: ${c}`);
        });
      }

      const configuredIndex = questionData.correctIndex ?? 0;
      const configuredLetter = String.fromCharCode(65 + configuredIndex);

      const imageUrls = extractImageUrls(questionData);
      const contentParts: Array<Record<string, unknown>> = [];

      const imageResults = await Promise.allSettled(
        imageUrls.map(async (imgUrl) => {
          const dataMatch = imgUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (dataMatch) {
            return {
              inlineData: {
                mimeType: dataMatch[1],
                data: dataMatch[2],
              },
            };
          }
          if (isSafeExternalImageUrl(imgUrl)) {
            const fetchRes = await fetchImage(imgUrl, { signal: AbortSignal.timeout(2000), redirect: "error" });
            if (fetchRes.ok) {
              const buffer = await fetchRes.arrayBuffer();
              const mimeType = fetchRes.headers.get("content-type")?.split(";")[0] || "image/jpeg";
              return {
                inlineData: {
                  mimeType,
                  data: Buffer.from(buffer).toString("base64"),
                },
              };
            }
          }
          return null;
        })
      );

      imageResults.forEach((res) => {
        if (res.status === "fulfilled" && res.value) {
          contentParts.push(res.value);
        }
      });

      const curriculumPrompt = getCurriculumConstraintPrompt(reqLocationOrder);

      const userPrompt = `
You are an expert mathematics professor explaining a multiple-choice mathematics problem from an educational adventure game.

PROBLEM STATEMENT:
${promptText}

MULTIPLE-CHOICE OPTIONS:
${choicesTexts.join("\n")}

GAME DATABASE CONFIGURATION:
Configured Correct Option in database: Option ${configuredLetter} (index ${configuredIndex})

${curriculumPrompt}

MANDATORY INSTRUCTIONS:
You MUST structure your response into the following two sections in order:

### Step-by-Step Derivation & Explanation
1. PROPORTIONAL BREVITY (NEVER WRITE AN ESSAY FOR SIMPLE QUESTIONS):
   - Strictly calibrate the length of the explanation to the complexity of the question.
   - For simple or standard questions (e.g., finding vertical/horizontal asymptotes of a rational function, basic function evaluations, direct formula applications, simple algebraic solutions), keep the explanation concise, direct, and focused—typically 2 to 5 lines. State the key principle (e.g. "Vertical asymptotes occur where the denominator is zero and the numerator is non-zero"), show the calculation, and state the result.
   - Do NOT write lengthy essays, do NOT over-complicate trivial concepts, and avoid unnecessary filler or verbose preambles.
   - Only provide longer derivations when the problem genuinely involves multi-step reasoning, trigonometric identities, or complex proofs.
2. ALTERNATIVE APPROACHES: Only include a brief note if an inspection shortcut or trick is genuinely insightful and distinct from the standard method. For routine direct problems, skip this note entirely.
3. CLEAR PEDAGOGY: State the relevant rule or theorem concisely, show the intermediate math, and conclude directly.
4. FORMATTING: Use standard LaTeX ($...$ for inline, $$...$$ for display equations).
5. Identify the correct result by its mathematical content. Answer positions are shuffled in play. Use the original option letter only in the verification block below.

### Verification
CORRECT_OPTION: [A, B, C, or D]
IS_DISCREPANCY: [TRUE or FALSE]
DISCREPANCY_NOTE: [If IS_DISCREPANCY is TRUE, explain author error here. If FALSE, write: None]
`.trim();

      contentParts.push({ text: userPrompt });
      const formattedContents = [{ role: "user", parts: contentParts }];

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          try {
            controller.enqueue(encoder.encode(": connected\n\n"));

            let streamedAnyChunk = false;
            let lastErrorMsg = "";
            let isBillingExhausted = false;
            let isKeyDenied = false;

            for (const candidate of CANDIDATE_MODELS) {
              try {
                console.log(`[Gemini Solver] Attempting model ${candidate.name}...`);
                const config: Record<string, unknown> = {
                  systemInstruction:
                    "You are an expert mathematics professor and curriculum auditor for the IB DP Mathematics AA HL curriculum. Calibrate explanation length strictly to question difficulty: provide brief, crisp solutions (2-5 lines) for direct/routine questions (such as finding asymptotes, basic function evaluations, or formula applications) without unnecessary preamble or fluff, and reserve fuller derivations for genuinely multi-step or complex problems, followed by the short '### Verification' block.",
                  maxOutputTokens: 8192,
                };

                if (candidate.thinkingConfig) {
                  config.thinkingConfig = candidate.thinkingConfig;
                }

                const responseStream = await ai.models.generateContentStream({
                  model: candidate.name,
                  contents: formattedContents,
                  config,
                });

                let lastFinishReason = "";

                for await (const chunk of responseStream) {
                  if (chunk.candidates?.[0]?.finishReason) {
                    lastFinishReason = chunk.candidates[0].finishReason;
                  }

                  let text = chunk.text || "";
                  if (!text && chunk.candidates?.[0]?.content?.parts) {
                    text = chunk.candidates[0].content.parts
                      .filter((p) => !p.thought && typeof p.text === "string")
                      .map((p) => p.text)
                      .join("");
                  }

                  if (text) {
                    streamedAnyChunk = true;
                    controller.enqueue(
                      encoder.encode(`data: ${JSON.stringify({ type: "chunk", text })}\n\n`)
                    );
                  }
                }

                if (streamedAnyChunk && lastFinishReason && lastFinishReason !== "STOP") {
                  throw new Error("Incomplete model response.");
                }
                if (streamedAnyChunk) {
                  const durationMs = Date.now() - startTime;
                  console.log(`[Gemini Solver] Completed with ${candidate.name} in ${durationMs}ms`);
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        type: "done",
                        model: candidate.name,
                        locationOrder: reqLocationOrder,
                      })}\n\n`
                    )
                  );
                  controller.close();
                  return;
                } else {
                  console.warn(
                    `[Gemini Solver] Model ${candidate.name} produced 0 text chunks. Finish reason: ${lastFinishReason || "NONE"}`
                  );
                  lastErrorMsg = `Model ${candidate.name} completed with 0 text tokens (finish reason: ${lastFinishReason || "exhausted/empty"}).`;
                }
              } catch (modelErr: unknown) {
                const rawMsg = modelErr instanceof Error ? modelErr.message : String(modelErr);
                console.warn(`[Gemini Solver] Model ${candidate.name} error.`);

                if (
                  rawMsg.includes("402") ||
                  rawMsg.includes("429") ||
                  rawMsg.includes("prepay") ||
                  rawMsg.includes("prepago") ||
                  rawMsg.includes("RESOURCE_EXHAUSTED")
                ) {
                  isBillingExhausted = true;
                }
                if (
                  rawMsg.includes("denied access") ||
                  rawMsg.includes("PERMISSION_DENIED") ||
                  rawMsg.includes("403") ||
                  rawMsg.includes("API_KEY_INVALID")
                ) {
                  isKeyDenied = true;
                }

                const matchMsg = rawMsg.match(/"message":\s*"([^"]+)"/);
                lastErrorMsg = matchMsg ? matchMsg[1].replace(/\\n/g, " ") : "Model request failed.";

                if (streamedAnyChunk || isBillingExhausted || isKeyDenied) {
                  break;
                }
              }
            }

            let finalUserError =
              "All available models are temporarily busy. Please try again in a few moments.";
            if (isBillingExhausted) {
              finalUserError = "Server Gemini quota is exhausted. Please check server billing or quota settings.";
            } else if (isKeyDenied) {
              finalUserError = "Server Gemini API key error: key is invalid or denied permission.";
            } else if (lastErrorMsg) {
              finalUserError = "Could not generate an explanation right now. Please try again.";
            }

            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  type: "error",
                  error: finalUserError,
                  needsApiKey: isKeyDenied || isBillingExhausted,
                  isBillingError: isBillingExhausted,
                })}\n\n`
              )
            );
            controller.close();
          } catch {
            console.error("[Gemini Solver Stream Fatal Error]");
            try {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    type: "error",
                    error: "Internal stream error.",
                  })}\n\n`
                )
              );
            } catch {}
            try {
              controller.close();
            } catch {}
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    } catch {
      console.error("[Gemini Solver API Error]");
      return NextResponse.json(
        {
          error: "Failed to generate solution.",
        },
        { status: 500 }
      );
    }
  };
}
