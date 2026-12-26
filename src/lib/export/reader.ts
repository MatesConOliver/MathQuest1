import { collection, getDocs, type Firestore } from 'firebase/firestore';
import type { ExportCategory, LoadedRawDatasets, RawDocumentEntry } from './types';

export type SourceCollectionName = keyof LoadedRawDatasets;

/**
 * Explicit read-only allowlist of Firestore collections that Export Center may
 * ever read. Never includes `characters`, `users`, `reports`, `submissions`,
 * or any auth/private collection.
 */
const CATEGORY_COLLECTIONS: Record<ExportCategory, SourceCollectionName[]> = {
  items: ['items'],
  questions: ['questions', 'locations'],
  locations: ['locations', 'subAreas'],
  subAreas: ['subAreas', 'locations', 'encounters'],
  encounters: ['encounters', 'locations', 'subAreas', 'foes'],
  foes: ['foes'],
  stories: ['stories'],
  tags: ['questions', 'locations'],
};

export function getRequiredCollectionsForCategory(category: ExportCategory): SourceCollectionName[] {
  return [...CATEGORY_COLLECTIONS[category]];
}

export interface ReadOnlyLoaderDeps {
  fetchCollection: (name: SourceCollectionName) => Promise<RawDocumentEntry[]>;
}

/**
 * Loads ONLY the Firestore collections required for `category` using one-shot
 * `getDocs` reads. Throws immediately if ANY required collection fails so a
 * partial export is never presented as complete.
 */
export async function loadCategoryDatasets(
  db: Firestore,
  category: ExportCategory,
  deps?: ReadOnlyLoaderDeps
): Promise<LoadedRawDatasets> {
  const required = getRequiredCollectionsForCategory(category);
  const fetcher: (name: SourceCollectionName) => Promise<RawDocumentEntry[]> =
    deps?.fetchCollection ??
    (async (name: SourceCollectionName) => {
      const snap = await getDocs(collection(db, name));
      return snap.docs.map((docSnap) => ({
        id: docSnap.id,
        data: (docSnap.data() ?? {}) as Record<string, unknown>,
      }));
    });

  const results = await Promise.all(
    required.map(async (colName) => {
      const docs = await fetcher(colName);
      return [colName, docs] as const;
    })
  );

  const datasets: LoadedRawDatasets = {};
  for (const [colName, docs] of results) {
    datasets[colName] = docs;
  }
  return datasets;
}
