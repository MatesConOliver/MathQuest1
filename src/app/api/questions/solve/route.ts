import { createSolvePostHandler } from "@/lib/server/solveQuestionHandler";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const POST = createSolvePostHandler();
