import { doc, runTransaction, serverTimestamp, type Firestore } from 'firebase/firestore';
import type { ExplanationDraftDoc, QuestionDoc } from '@/types/game';
import {
  EXPLANATION_DRAFTS_COLLECTION, buildPublishPatch, isDraftStaleForQuestion,
  hasPublishedExplanation,
} from './explanations';

// Generation can take minutes. Keep a draft saved meanwhile, including after a refresh.
export async function saveNewBatchDraft(db: Firestore, draft: ExplanationDraftDoc) {
  const ref = doc(db, EXPLANATION_DRAFTS_COLLECTION, draft.questionId);
  await runTransaction(db, async tx => {
    if ((await tx.get(ref)).exists()) throw new Error('Draft already exists. Refresh the queue.');
    tx.set(ref, draft);
  });
}

// Read the actual question and saved draft before publishing. Both writes commit together.
// A single explicit publication may include unsaved edits from the review dialog.
export async function publishExplanation(
  db: Firestore, draft: ExplanationDraftDoc, original: ExplanationDraftDoc | null,
  bulk = false,
) {
  const id = draft.questionId;
  const questionRef = doc(db, 'questions', id);
  const draftRef = doc(db, EXPLANATION_DRAFTS_COLLECTION, id);
  return runTransaction(db, async tx => {
    const questionSnap = await tx.get(questionRef);
    const saved = (await tx.get(draftRef)).data() as ExplanationDraftDoc | undefined;
    if (!questionSnap.exists()) throw new Error('Question no longer available.');
    const question = { ...questionSnap.data(), id } as QuestionDoc;
    if (isDraftStaleForQuestion(draft, question)) {
      throw new Error('Question changed. Refresh, review and save the draft again.');
    }
    if (hasPublishedExplanation(question)) throw new Error('Already published. Refresh to see the solution.');
    if (original ? !saved || saved.text !== original.text ||
        saved.questionSnapshotHash !== original.questionSnapshotHash ||
        saved.generatedAt !== original.generatedAt || saved.isDiscrepancy !== original.isDiscrepancy
        : !!saved) throw new Error('Draft changed. Refresh before publishing.');
    if (bulk && (!saved?.reviewed || saved.isDiscrepancy || saved.text !== draft.text)) {
      throw new Error('Review required.');
    }
    const result = buildPublishPatch(question, draft, serverTimestamp());
    if (!result.ok) throw new Error(result.message);
    tx.update(questionRef, result.patch);
    if (saved) tx.delete(draftRef);
    return result.patch;
  });
}
