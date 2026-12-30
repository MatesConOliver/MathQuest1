"use client";

import React, { useState } from "react";
import { QuestionDoc, Character, SubArea, ContentBlock } from "@/types/game";
import { User } from "firebase/auth";
import { doc, getDoc, serverTimestamp, setDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { BlockMath, InlineMath } from "react-katex";
import { studentExplanation } from "@/lib/questionDisplay";
import { MathMarkdown } from "@/components/MathMarkdown";
import { ReportIssueModal } from "@/components/ReportIssueModal";
import { GameIcon } from "@/components/GameIcon";
import {
  EXPLANATION_REQUESTS_COLLECTION,
  isValidQuestionIdForRequest,
  resolvePublishedExplanation,
  submitExplanationRequest,
} from "@/lib/explanations";

interface SolutionModalProps {
  question: QuestionDoc;
  correctChoice: React.ReactNode;
  selectedChoice: number | null;
  user: User | null;
  character: Character | null;
  subArea?: SubArea | null;
  onClose: () => void;
}

function getEmbeddableVideoUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("youtube.com")) {
      const v = parsed.searchParams.get("v");
      if (v) return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    if (parsed.hostname.includes("youtu.be")) {
      const v = parsed.pathname.slice(1);
      if (v) return `https://www.youtube-nocookie.com/embed/${v}`;
    }
    if (parsed.hostname.includes("vimeo.com")) {
      const id = parsed.pathname.split("/").pop();
      if (id) return `https://player.vimeo.com/video/${id}`;
    }
    return null;
  } catch {
    return null;
  }
}

const renderStructuredContent = (blocks: ContentBlock[] | undefined, isBlock = false) => {
  if (!blocks) return null;
  const MathComponent = isBlock ? BlockMath : InlineMath;
  return (
    <>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "text":
            return <span key={index}>{block.value}</span>;
          case "latex":
            try {
              return (
                <span key={index} className="inline-block mx-1">
                  <MathComponent math={block.value} />
                </span>
              );
            } catch {
              return (
                <span key={index} className="text-red-400 font-mono">
                  {`$${block.value}$`}
                </span>
              );
            }
          case "image":
            return (
              <img
                key={index}
                src={block.value}
                alt="Question diagram"
                className="my-2 rounded-xl max-h-56 max-w-full object-contain mx-auto bg-black/40 border border-white/20 p-1 block shadow-lg"
              />
            );
          default:
            return null;
        }
      })}
    </>
  );
};

export function SolutionModal({
  question,
  correctChoice,
  selectedChoice,
  user,
  character,
  subArea,
  onClose,
}: SolutionModalProps) {
  const [showReportModal, setShowReportModal] = useState(false);
  const [requestState, setRequestState] = useState<
    "idle" | "sending" | "sent" | "already" | "error"
  >("idle");

  const published = resolvePublishedExplanation(question);
  const solutionUrl = published.solutionUrl;
  const embedUrl = solutionUrl ? getEmbeddableVideoUrl(solutionUrl) : null;
  const isDirectImage = solutionUrl
    ? /\.(jpeg|jpg|gif|png|svg|webp)($|\?)/i.test(solutionUrl)
    : false;
  const isDirectVideo = solutionUrl ? /\.(mp4|webm|ogg)($|\?)/i.test(solutionUrl) : false;

  const configuredIndex = typeof question.correctIndex === "number" ? question.correctIndex : 0;
  const configuredLetter = String.fromCharCode(65 + configuredIndex);

  const handleRequestExplanation = async () => {
    if (requestState === "sending" || requestState === "sent" || requestState === "already") return;
    if (!user || !isValidQuestionIdForRequest(question.id)) {
      setRequestState("error");
      return;
    }

    setRequestState("sending");
    const result = await submitExplanationRequest({
      uid: user.uid,
      questionId: question.id,
      checkExists: async (requestId) => {
        const snap = await getDoc(doc(db, EXPLANATION_REQUESTS_COLLECTION, requestId));
        return snap.exists();
      },
      createDoc: async (requestId, payload) => {
        await setDoc(doc(db, EXPLANATION_REQUESTS_COLLECTION, requestId), payload);
      },
      serverTimestamp: () => serverTimestamp(),
    });

    if (result.status === "created") {
      setRequestState("sent");
    } else if (result.status === "already_requested") {
      setRequestState("already");
    } else {
      setRequestState("error");
    }
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/85 backdrop-blur-md flex items-center justify-center z-50 p-3 sm:p-4 animate-in fade-in duration-200">
        <div className="bg-gray-900 border-2 border-indigo-500/60 rounded-2xl w-full max-w-3xl max-h-[92vh] flex flex-col shadow-2xl text-white overflow-hidden">
          {/* Header */}
          <div className="px-5 sm:px-6 py-3.5 border-b border-gray-800 flex justify-between items-center bg-gray-800/60">
            <div className="flex items-center gap-2.5">
              <GameIcon name="hint" fallback="💡" size="xl" />
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base sm:text-lg font-black text-indigo-300">
                    Question explanation
                  </h2>
                  {published.source === "gm" && (
                    <span className="text-[10px] font-bold bg-amber-900/60 text-amber-300 border border-amber-500/50 px-2 py-0.5 rounded-full">
                      Teacher Explanation
                    </span>
                  )}
                  {published.source === "ai" && (
                    <span className="text-[10px] font-bold bg-indigo-900/60 text-indigo-200 border border-indigo-400/50 px-2 py-0.5 rounded-full">
                      Published Explanation
                    </span>
                  )}
                  {published.source === "url_only" && (
                    <span className="text-[10px] font-bold bg-sky-900/60 text-sky-200 border border-sky-400/50 px-2 py-0.5 rounded-full">
                      Solution Resource
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray-400">Step-by-Step Problem Walkthrough</p>
              </div>
            </div>

            <button
              onClick={onClose}
              aria-label="Close explanation"
              className="w-8 h-8 rounded-full bg-gray-800 hover:bg-gray-700 flex items-center justify-center text-gray-300 hover:text-white transition-colors"
            >
              ✕
            </button>
          </div>

          {/* Body */}
          <div className="p-4 sm:p-6 overflow-y-auto space-y-4 flex-1 custom-scrollbar">
            {/* 1. Problem Statement Card */}
            <div className="bg-black/50 p-4 rounded-xl border border-gray-800 text-sm leading-relaxed text-gray-200 space-y-2">
              <div className="flex justify-between items-center text-[10px] font-bold text-gray-400 uppercase tracking-wider">
                <span>Problem Statement:</span>
                <span className="text-emerald-400 font-mono text-xs">
                  Correct answer · {configuredLetter}
                </span>
              </div>
              <div className="font-serif text-gray-100">
                {question.promptContent?.length ? (
                  renderStructuredContent(question.promptContent, true)
                ) : question.promptType === "latex" ? (
                  <div className="overflow-x-auto py-1">
                    <BlockMath math={question.promptLatex || ""} />
                  </div>
                ) : question.promptType === "image" && question.promptImageUrl ? (
                  <img
                    src={question.promptImageUrl}
                    alt="Question"
                    className="max-h-48 rounded-xl border border-white/20 mx-auto bg-black/40 p-1 block shadow-md"
                  />
                ) : (
                  <div>{question.promptText}</div>
                )}
              </div>
              <div className="flex items-center gap-2 text-emerald-300 overflow-x-auto">
                {correctChoice}
              </div>
            </div>

            {/* 2. Written Explanation (if published) */}
            {published.text && (
              <div className="bg-indigo-950/30 p-4 sm:p-5 rounded-xl border border-indigo-800/40 text-sm leading-relaxed shadow-lg">
                <h4 className="text-xs font-bold text-indigo-300 uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                  <span>📝</span> Explanation
                </h4>
                <div className="text-gray-200 font-serif">
                  <MathMarkdown content={studentExplanation(published.text)} />
                </div>
              </div>
            )}

            {/* 3. No explanation available yet */}
            {!published.hasExplanation && (
              <div className="bg-gray-800/50 border border-gray-700 p-5 rounded-xl text-center space-y-3">
                <p className="text-sm text-gray-200 font-semibold">
                  No explanation has been published for this question yet.
                </p>
                {isValidQuestionIdForRequest(question.id) && (
                  <div className="flex flex-col items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleRequestExplanation}
                      disabled={
                        requestState === "sending" ||
                        requestState === "sent" ||
                        requestState === "already"
                      }
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-75 text-white font-bold text-xs transition-colors"
                    >
                      {requestState === "sending"
                        ? "Sending..."
                        : requestState === "sent"
                          ? "Explanation Requested ✓"
                          : requestState === "already"
                            ? "Already Requested ✓"
                            : requestState === "error"
                              ? "Could not send request. Try again."
                              : "Request Explanation"}
                    </button>
                    {requestState === "sent" && (
                      <p className="text-[11px] text-emerald-300">
                        Your teacher has received your request.
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 4. Embedded Video or Solution Resource */}
            {embedUrl && (
              <div className="aspect-video w-full rounded-xl overflow-hidden border border-gray-700 shadow-lg">
                <iframe
                  src={embedUrl}
                  title="Video Walkthrough"
                  className="w-full h-full"
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                />
              </div>
            )}

            {isDirectVideo && solutionUrl && (
              <div className="w-full rounded-xl overflow-hidden border border-gray-700 shadow-lg">
                <video src={solutionUrl} controls className="w-full max-h-80 bg-black" />
              </div>
            )}

            {isDirectImage && solutionUrl && (
              <div className="w-full flex justify-center bg-black/30 p-2 rounded-xl border border-gray-800">
                <img
                  src={solutionUrl}
                  alt="Solution Diagram"
                  className="max-h-96 rounded-lg object-contain shadow"
                />
              </div>
            )}

            {solutionUrl && !embedUrl && !isDirectImage && !isDirectVideo && (
              <div className="bg-indigo-950/40 border border-indigo-800/60 p-4 rounded-xl text-center space-y-2">
                <p className="text-xs text-indigo-200">
                  Interactive walkthrough or external resource:
                </p>
                <a
                  href={solutionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold px-4 py-2 rounded-xl text-xs shadow-md transition-transform hover:scale-105"
                >
                  <span>↗</span> Open Solution Resource in New Tab
                </a>
              </div>
            )}
          </div>

          {/* Footer with Report Button and Close Button */}
          <div className="px-5 sm:px-6 py-3 border-t border-gray-800 bg-gray-900/90 flex flex-wrap justify-between items-center gap-3">
            <button
              onClick={() => setShowReportModal(true)}
              className="px-3.5 py-2 bg-amber-950/70 hover:bg-amber-900 text-amber-300 hover:text-amber-200 border border-amber-600/50 rounded-xl text-xs font-bold transition-all hover:scale-105 active:scale-95 flex items-center gap-1.5 shadow"
            >
              <GameIcon name="bounty" fallback="🎁" size="sm" />
              <span>Report issue with question or answer</span>
              <span className="text-[10px] bg-yellow-400/20 text-yellow-300 px-1.5 py-0.5 rounded font-black border border-yellow-500/30 inline-flex items-center gap-1">
                <GameIcon name="bounty" fallback="🎁" size="xs" /> Bounty
              </span>
            </button>

            <button
              onClick={onClose}
              className="bg-gray-800 hover:bg-gray-700 text-white font-bold py-2 px-5 rounded-xl text-xs transition-colors"
            >
              Back to Battle
            </button>
          </div>
        </div>
      </div>

      {/* Flag / Report Modal */}
      {showReportModal && (
        <ReportIssueModal
          user={user}
          character={character}
          question={question}
          selectedChoice={selectedChoice}
          subArea={subArea}
          aiSolutionText={published.text}
          onClose={() => setShowReportModal(false)}
        />
      )}
    </>
  );
}
