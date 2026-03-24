// services/questionBankService.ts
/**
 * Ngân hàng câu hỏi — Firebase CRUD Service
 *
 * Cấu trúc Firestore:
 *   questionBank/{qId}   — metadata + text + options
 *   questionBank/{qId}/images/{imgDocId}  — base64 ảnh (chunked)
 */

import {
  collection,
  doc,
  addDoc,
  getDoc,
  getDocs,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { db } from './firebaseService';
import type { QuestionOption, QuestionType, ImageData } from '../types';

// ─── Types ──────────────────────────────────────────────────────────────────

export type BankQuestionType =
  | 'multiple_choice'
  | 'true_false'
  | 'short_answer'
  | 'writing';

export type DifficultyLevel =
  | 'Nhận biết'
  | 'Thông hiểu'
  | 'Vận dụng'
  | 'Vận dụng cao';

export interface BankQuestion {
  id: string;            // Firestore doc ID
  teacherId: string;
  grade: string;         // '6'…'12'
  topic: string;
  level: DifficultyLevel;
  type: BankQuestionType;
  text: string;          // HTML / LaTeX text
  options: QuestionOption[];
  correctAnswer: string | null;
  solution: string;
  images: BankImage[];   // lightweight — base64 loaded on demand
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
}

/** Lightweight image reference (base64 may be empty until loaded) */
export interface BankImage {
  id: string;
  contentType: string;
  base64: string;        // may be '' until loadQuestionImages() is called
}

export interface BankFilter {
  teacherId?: string;
  grade?: string;
  topic?: string;
  level?: string;
  type?: string;
}

export interface ImportProgress {
  done: number;
  total: number;
  phase: 'images' | 'questions';
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const CHUNK_SIZE = 750_000; // 750 KB per Firestore field

const sanitize = (obj: any): any => {
  if (obj === undefined || obj === null) return null;
  try {
    return JSON.parse(
      JSON.stringify(obj, (_k, v) => {
        if (v === undefined) return null;
        if (typeof v === 'number' && (isNaN(v) || !isFinite(v))) return 0;
        if (typeof v === 'function') return undefined;
        return v;
      })
    );
  } catch {
    return null;
  }
};

const toDate = (ts: any): Date => {
  if (!ts) return new Date();
  if (ts instanceof Timestamp) return ts.toDate();
  if (ts instanceof Date) return ts;
  return new Date(ts);
};

// ─── Save images to subcollection ───────────────────────────────────────────

async function saveImagesToSubcollection(
  questionId: string,
  images: ImageData[]
): Promise<void> {
  const imagesCol = collection(db, 'questionBank', questionId, 'images');

  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const base64 = img.base64 || '';

    if (base64.length > CHUNK_SIZE) {
      const totalChunks = Math.ceil(base64.length / CHUNK_SIZE);
      for (let c = 0; c < totalChunks; c++) {
        const chunk = base64.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
        const d = sanitize({
          imageIndex: i,
          id: img.id,
          contentType: img.contentType || 'image/png',
          base64: chunk,
          chunkIndex: c,
          totalChunks,
        });
        if (d) await addDoc(imagesCol, d);
      }
    } else {
      const d = sanitize({
        imageIndex: i,
        id: img.id,
        contentType: img.contentType || 'image/png',
        base64,
        chunkIndex: 0,
        totalChunks: 1,
      });
      if (d) await addDoc(imagesCol, d);
    }
  }
}

// ─── Delete images subcollection ────────────────────────────────────────────

async function deleteImagesSubcollection(questionId: string): Promise<void> {
  const snap = await getDocs(
    collection(db, 'questionBank', questionId, 'images')
  );
  await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
}

// ─── Load images from subcollection ────────────────────────────────────────

async function loadImagesFromSubcollection(
  questionId: string
): Promise<BankImage[]> {
  const snap = await getDocs(
    collection(db, 'questionBank', questionId, 'images')
  );
  if (snap.empty) return [];

  // Group chunks by imageIndex + id
  type ChunkInfo = {
    imageIndex: number;
    id: string;
    contentType: string;
    chunkIndex: number;
    totalChunks: number;
    base64: string;
  };
  const chunks: ChunkInfo[] = snap.docs.map((d) => d.data() as ChunkInfo);

  const map = new Map<string, ChunkInfo[]>();
  for (const c of chunks) {
    const key = `${c.imageIndex}_${c.id}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(c);
  }

  const result: BankImage[] = [];
  for (const [, chs] of map) {
    chs.sort((a, b) => (a.chunkIndex || 0) - (b.chunkIndex || 0));
    result.push({
      id: chs[0].id,
      contentType: chs[0].contentType || 'image/png',
      base64: chs.map((c) => c.base64 || '').join(''),
    });
  }

  result.sort((a, b) => {
    const ai = chunks.find((c) => c.id === a.id)?.imageIndex || 0;
    const bi = chunks.find((c) => c.id === b.id)?.imageIndex || 0;
    return ai - bi;
  });

  return result;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Save a single question to the bank.
 * Returns the new document ID.
 */
export async function saveBankQuestion(
  data: Omit<BankQuestion, 'id' | 'createdAt' | 'updatedAt'>,
  images: ImageData[] = []
): Promise<string> {
  const hasImages = images.some((img) => img.base64 && img.base64.length > 0);

  // Strip base64 from main doc
  const docData = sanitize({
    teacherId: data.teacherId,
    grade: data.grade,
    topic: data.topic || '',
    level: data.level || 'Nhận biết',
    type: data.type,
    text: data.text,
    options: (data.options || []).map((o) => ({
      letter: o.letter,
      text: o.text,
      isCorrect: o.isCorrect ?? false,
    })),
    correctAnswer: data.correctAnswer ?? null,
    solution: data.solution || '',
    tags: data.tags || [],
    hasImages,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const ref = await addDoc(collection(db, 'questionBank'), docData);

  if (hasImages) {
    await saveImagesToSubcollection(ref.id, images);
  }

  return ref.id;
}

/**
 * Update an existing bank question.
 */
export async function updateBankQuestion(
  id: string,
  data: Partial<Omit<BankQuestion, 'id' | 'createdAt' | 'updatedAt'>>,
  newImages?: ImageData[]
): Promise<void> {
  const hasImages =
    newImages !== undefined
      ? newImages.some((img) => img.base64 && img.base64.length > 0)
      : undefined;

  const update: any = {
    updatedAt: serverTimestamp(),
  };

  if (data.text !== undefined) update.text = data.text;
  if (data.options !== undefined)
    update.options = (data.options || []).map((o) => ({
      letter: o.letter,
      text: o.text,
      isCorrect: o.isCorrect ?? false,
    }));
  if (data.correctAnswer !== undefined) update.correctAnswer = data.correctAnswer ?? null;
  if (data.solution !== undefined) update.solution = data.solution || '';
  if (data.grade !== undefined) update.grade = data.grade;
  if (data.topic !== undefined) update.topic = data.topic || '';
  if (data.level !== undefined) update.level = data.level;
  if (data.type !== undefined) update.type = data.type;
  if (data.tags !== undefined) update.tags = data.tags || [];
  if (hasImages !== undefined) update.hasImages = hasImages;

  await updateDoc(doc(db, 'questionBank', id), sanitize(update) || {});

  if (newImages !== undefined) {
    await deleteImagesSubcollection(id);
    if (hasImages) {
      await saveImagesToSubcollection(id, newImages);
    }
  }
}

/**
 * Delete a bank question and its images.
 */
export async function deleteBankQuestion(id: string): Promise<void> {
  await deleteImagesSubcollection(id);
  await deleteDoc(doc(db, 'questionBank', id));
}

/**
 * Load images for a specific question (on demand).
 */
export async function loadQuestionImages(id: string): Promise<BankImage[]> {
  return loadImagesFromSubcollection(id);
}

/**
 * Parse a Firestore document into a BankQuestion (without images).
 */
function parseDoc(id: string, data: any): BankQuestion {
  return {
    id,
    teacherId: data.teacherId || '',
    grade: data.grade || '',
    topic: data.topic || '',
    level: (data.level || 'Nhận biết') as DifficultyLevel,
    type: (data.type || 'multiple_choice') as BankQuestionType,
    text: data.text || '',
    options: (data.options || []).map((o: any) => ({
      letter: o.letter || '',
      text: o.text || '',
      isCorrect: o.isCorrect ?? false,
    })),
    correctAnswer: data.correctAnswer ?? null,
    solution: data.solution || '',
    images: [],
    tags: data.tags || [],
    createdAt: toDate(data.createdAt),
    updatedAt: toDate(data.updatedAt),
  };
}

/**
 * Get questions from the bank with optional filters.
 */
export async function getBankQuestions(
  filter: BankFilter = {}
): Promise<BankQuestion[]> {
  let q: any = collection(db, 'questionBank');

  const constraints: any[] = [];

  if (filter.teacherId) constraints.push(where('teacherId', '==', filter.teacherId));
  if (filter.grade) constraints.push(where('grade', '==', filter.grade));
  if (filter.topic) constraints.push(where('topic', '==', filter.topic));
  if (filter.level) constraints.push(where('level', '==', filter.level));
  if (filter.type) constraints.push(where('type', '==', filter.type));

  constraints.push(orderBy('createdAt', 'desc'));

  try {
    const snap = await getDocs(query(q, ...constraints));
    return snap.docs.map((d) => parseDoc(d.id, d.data()));
  } catch {
    // Firestore index may not be ready — fallback without orderBy
    const snap = await getDocs(
      constraints.length > 1
        ? query(q, ...constraints.slice(0, -1))
        : q
    );
    const results = snap.docs.map((d) => parseDoc(d.id, d.data()));
    results.sort(
      (a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0)
    );
    return results;
  }
}

/**
 * Get all unique topics for a teacher / grade.
 */
export async function getBankTopics(
  teacherId: string,
  grade?: string
): Promise<string[]> {
  const constraints: any[] = [where('teacherId', '==', teacherId)];
  if (grade) constraints.push(where('grade', '==', grade));

  const snap = await getDocs(query(collection(db, 'questionBank'), ...constraints));
  const topics = new Set<string>();
  snap.docs.forEach((d) => {
    const t = d.data().topic;
    if (t) topics.add(t);
  });
  return Array.from(topics).sort();
}

/**
 * Import a batch of questions from a parsed Word file.
 * Returns count of saved questions.
 */
export async function importQuestionsToBank(
  questions: Array<{
    type: BankQuestionType;
    text: string;
    options: QuestionOption[];
    correctAnswer: string | null;
    solution: string;
    images: ImageData[];
  }>,
  meta: { teacherId: string; grade: string; topic: string; level: DifficultyLevel },
  onProgress?: (p: ImportProgress) => void
): Promise<number> {
  let done = 0;
  for (const q of questions) {
    await saveBankQuestion(
      {
        teacherId: meta.teacherId,
        grade: meta.grade,
        topic: meta.topic,
        level: meta.level,
        type: q.type,
        text: q.text,
        options: q.options,
        correctAnswer: q.correctAnswer,
        solution: q.solution,
        images: [],
        tags: [],
      },
      q.images
    );
    done++;
    onProgress?.({ done, total: questions.length, phase: 'questions' });
  }
  return done;
}

// ─── Convert BankQuestion[] → ExamData format ────────────────────────────────

import type { ExamData, Question } from '../types';

/**
 * Convert selected BankQuestions (with images already loaded) into ExamData
 * that can be fed into createExam().
 */
export function bankQuestionsToExamData(
  selectedQuestions: BankQuestion[],
  loadedImages: Record<string, BankImage[]> // questionId → images
): ExamData {
  // Build a global image list with renamed IDs (q{n}_img{i})
  const allImages: ImageData[] = [];
  const questions: Question[] = [];

  let globalIdx = 0;

  for (const bq of selectedQuestions) {
    globalIdx++;
    const imgs = loadedImages[bq.id] || [];

    // Remap image IDs to avoid collisions
    const remappedImages: ImageData[] = imgs.map((img, i) => ({
      id: `q${globalIdx}_img${i}`,
      filename: `${img.id}.png`,
      base64: img.base64,
      contentType: img.contentType,
    }));

    // Update question text to reference new image IDs
    let text = bq.text;
    imgs.forEach((img, i) => {
      text = text.replace(
        new RegExp(img.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
        `q${globalIdx}_img${i}`
      );
    });

    // Remap option texts too
    const options = bq.options.map((o) => {
      let optText = o.text;
      imgs.forEach((img, i) => {
        optText = optText.replace(
          new RegExp(img.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'),
          `q${globalIdx}_img${i}`
        );
      });
      return { ...o, text: optText };
    });

    allImages.push(...remappedImages);

    questions.push({
      number: globalIdx,
      part: typeToPartName(bq.type),
      type: bq.type as any,
      text,
      options,
      correctAnswer: bq.correctAnswer,
      solution: bq.solution,
      images: remappedImages,
    } as unknown as Question);
  }

  // Build answers map
  const answers: Record<number, string> = {};
  questions.forEach((q) => {
    if (q.correctAnswer) {
      answers[q.number] = q.correctAnswer;
    }
  });

  // Build sections grouped by question type
  const sectionDefs: { type: BankQuestionType; name: string; description: string; sectionType: QuestionType }[] = [
    { type: 'multiple_choice', name: 'PHẦN 1. Trắc nghiệm nhiều lựa chọn', description: 'Thí sinh chọn một phương án đúng A, B, C hoặc D', sectionType: 'multiple_choice' },
    { type: 'true_false',      name: 'PHẦN 2. Trắc nghiệm đúng sai',       description: 'Thí sinh chọn Đúng hoặc Sai cho mỗi ý a), b), c), d)', sectionType: 'true_false' },
    { type: 'short_answer',    name: 'PHẦN 3. Trả lời ngắn',               description: 'Thí sinh điền đáp án số vào ô trống', sectionType: 'short_answer' },
    { type: 'writing',         name: 'PHẦN 4. Tự luận',                    description: 'Thí sinh trình bày lời giải', sectionType: 'writing' },
  ];

  const sections = sectionDefs
    .map((def) => ({
      name: def.name,
      description: def.description,
      points: '',
      questions: questions.filter((q) => q.type === def.type),
      sectionType: def.sectionType,
    }))
    .filter((s) => s.questions.length > 0);

  return {
    title: '',
    questions,
    sections,
    answers,
    images: allImages,
    timeLimit: 45,
  };
}

function typeToPartName(type: BankQuestionType): string {
  switch (type) {
    case 'multiple_choice': return 'PHẦN 1';
    case 'true_false':      return 'PHẦN 2';
    case 'short_answer':    return 'PHẦN 3';
    case 'writing':         return 'PHẦN 4';
    default:                return 'PHẦN 1';
  }
}
