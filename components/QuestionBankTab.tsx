// components/QuestionBankTab.tsx
/**
 * QuestionBankTab
 * ───────────────
 * - Upload Word (.docx) → parse → save toàn bộ câu vào ngân hàng
 * - Duyệt / lọc / xem trước / sửa / xóa từng câu
 * - Chọn câu → tạo đề online (callback → TeacherDashboard → PointsConfigEditor → createRoom)
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import type { User, ExamData, QuestionOption, ImageData } from '../types';
import { parseWordToExam } from '../services/mathWordParserService';
import {
  saveBankQuestion,
  updateBankQuestion,
  deleteBankQuestion,
  getBankQuestions,
  getBankTopics,
  loadQuestionImages,
  importQuestionsToBank,
  bankQuestionsToExamData,
  type BankQuestion,
  type BankImage,
  type BankQuestionType,
  type DifficultyLevel,
  type ImportProgress,
} from '../services/questionBankService';

// ─── Constants ────────────────────────────────────────────────────────────────

const GRADES = ['6', '7', '8', '9', '10', '11', '12'];
const LEVELS: DifficultyLevel[] = [
  'Nhận biết',
  'Thông hiểu',
  'Vận dụng',
  'Vận dụng cao',
];
const TYPES: { value: BankQuestionType; label: string; color: string }[] = [
  { value: 'multiple_choice', label: 'Trắc nghiệm', color: 'bg-blue-100 text-blue-700' },
  { value: 'true_false', label: 'Đúng / Sai', color: 'bg-green-100 text-green-700' },
  { value: 'short_answer', label: 'Trả lời ngắn', color: 'bg-orange-100 text-orange-700' },
  { value: 'writing', label: 'Tự luận', color: 'bg-purple-100 text-purple-700' },
];

const typeLabel = (t: string) =>
  TYPES.find((x) => x.value === t)?.label || t;
const typeColor = (t: string) =>
  TYPES.find((x) => x.value === t)?.color || 'bg-gray-100 text-gray-700';

const levelColor = (l: string) => {
  if (l === 'Nhận biết') return 'bg-emerald-100 text-emerald-700';
  if (l === 'Thông hiểu') return 'bg-blue-100 text-blue-700';
  if (l === 'Vận dụng cao') return 'bg-red-100 text-red-700';
  if (l === 'Vận dụng') return 'bg-orange-100 text-orange-700';
  return 'bg-gray-100 text-gray-600';
};

// ─── MathJax helper ───────────────────────────────────────────────────────────

declare global {
  interface Window {
    MathJax?: {
      typesetPromise?: (elements?: HTMLElement[]) => Promise<void>;
      typesetClear?: (elements?: HTMLElement[]) => void;
    };
  }
}

function MathContent({
  html,
  className = '',
  imageMap = {},
}: {
  html: string;
  className?: string;
  imageMap?: Record<string, BankImage>;
}) {
  const ref = useRef<HTMLDivElement>(null);

  // Replace [IMAGE:id] with <img> tags then typeset
  useEffect(() => {
    if (!ref.current) return;
    let content = html || '';
    content = content.replace(/\[IMAGE:([^\]]+)\]/g, (_m, id) => {
      const img = imageMap[id];
      if (img?.base64) {
        return `<img src="data:${img.contentType};base64,${img.base64}" style="max-width:100%;margin:6px 0;border-radius:6px;" />`;
      }
      return `<span style="padding:2px 8px;background:#fef3c7;border:1px dashed #f59e0b;border-radius:4px;font-size:12px;">[Hình: ${id}]</span>`;
    });
    ref.current.innerHTML = content;

    const t = setTimeout(() => {
      if (ref.current && window.MathJax?.typesetPromise) {
        window.MathJax.typesetClear?.([ref.current]);
        window.MathJax.typesetPromise([ref.current]).catch(() => {});
      }
    }, 20);
    return () => clearTimeout(t);
  }, [html, imageMap]);

  return <div ref={ref} className={className} />;
}

/**
 * Render images from imageMap as <img> blocks (images are stored separately,
 * not as [IMAGE:id] refs in text — same pattern as ExamRoom).
 */
function BankImagesBlock({ imageMap }: { imageMap: Record<string, BankImage> }) {
  const images = Object.values(imageMap).filter((img) => img.base64);
  if (images.length === 0) return null;
  return (
    <div className="mt-2 space-y-2">
      {images.map((img) => (
        <div key={img.id} className="flex justify-center">
          <img
            src={img.base64.startsWith('data:') ? img.base64 : `data:${img.contentType};base64,${img.base64}`}
            alt=""
            className="block max-w-full h-auto mx-auto rounded-lg border border-slate-200 shadow-sm"
            style={{ maxHeight: '280px' }}
            onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
          />
        </div>
      ))}
    </div>
  );
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface QuestionBankTabProps {
  user: User;
  classes: { id: string; name: string }[];
  /** Called when teacher wants to create an exam from selected questions */
  onCreateExam: (examData: ExamData, meta: { title: string; timeLimit: number }) => void;
}

// ─── Sub-screens ─────────────────────────────────────────────────────────────

type Screen = 'browse' | 'upload';

// ─── EditModal ────────────────────────────────────────────────────────────────

function EditModal({
  question,
  imageMap,
  onSave,
  onClose,
}: {
  question: BankQuestion;
  imageMap: Record<string, BankImage>;  // passed live from parent — updates when cache loads
  onSave: (updated: BankQuestion) => Promise<void>;
  onClose: () => void;
}) {
  const [q, setQ] = useState<BankQuestion>({ ...question });
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<'edit' | 'preview'>('edit');

  const set = (field: keyof BankQuestion, val: any) =>
    setQ((prev) => ({ ...prev, [field]: val }));

  const setOption = (idx: number, field: keyof QuestionOption, val: any) => {
    const opts = [...q.options];
    opts[idx] = { ...opts[idx], [field]: val };
    setQ((prev) => ({ ...prev, options: opts }));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave(q);
      onClose();
    } catch (err) {
      alert('❌ Lỗi lưu: ' + (err as Error).message);
    }
    setSaving(false);
  };

  const changed = JSON.stringify(q) !== JSON.stringify(question);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 backdrop-blur-sm p-4 pt-6 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl border border-slate-200 mb-8">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
          <div>
            <h2 className="font-bold text-slate-800">✏️ Sửa câu hỏi</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {typeLabel(q.type)} · {q.level} · Khối {q.grade}
            </p>
          </div>
          <div className="flex gap-2 items-center">
            <div className="flex bg-slate-100 rounded-xl p-1 gap-1">
              {(['edit', 'preview'] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    tab === t ? 'bg-white text-slate-700 shadow-sm' : 'text-slate-400 hover:text-slate-600'
                  }`}
                >
                  {t === 'edit' ? '✏️ Sửa' : '👁️ Xem'}
                </button>
              ))}
            </div>
            <button
              onClick={onClose}
              className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-xl transition"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Edit tab */}
        {tab === 'edit' && (
          <div className="px-6 py-5 space-y-4">
            {/* Meta */}
            <div className="grid grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Khối</label>
                <select
                  value={q.grade}
                  onChange={(e) => set('grade', e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                >
                  {GRADES.map((g) => (
                    <option key={g} value={g}>
                      Khối {g}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Mức độ</label>
                <select
                  value={q.level}
                  onChange={(e) => set('level', e.target.value as DifficultyLevel)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                >
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Chủ đề</label>
                <input
                  value={q.topic}
                  onChange={(e) => set('topic', e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                  placeholder="Nhập chủ đề..."
                />
              </div>
            </div>

            {/* Question text */}
            <div>
              <label className="block text-xs font-semibold text-slate-500 mb-1">
                Nội dung câu hỏi
              </label>
              <textarea
                value={q.text}
                onChange={(e) => set('text', e.target.value)}
                rows={4}
                className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-teal-500 resize-y"
              />
            </div>

            {/* Options */}
            {(q.type === 'multiple_choice' || q.type === 'true_false') && (
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-2">
                  Phương án{' '}
                  <span className="font-normal text-slate-400">
                    (click ✓ để chọn đáp án đúng)
                  </span>
                </label>
                <div className="space-y-2">
                  {q.options.map((opt, i) => (
                    <div
                      key={opt.letter}
                      className={`flex items-start gap-2 p-2.5 rounded-xl border transition ${
                        opt.isCorrect
                          ? 'border-emerald-400 bg-emerald-50'
                          : 'border-slate-200 hover:border-teal-300'
                      }`}
                    >
                      <button
                        onClick={() => {
                          const opts = q.options.map((o, j) => ({
                            ...o,
                            isCorrect: q.type === 'multiple_choice' ? j === i : j === i ? !o.isCorrect : o.isCorrect,
                          }));
                          setQ((prev) => ({ ...prev, options: opts }));
                        }}
                        className={`w-7 h-7 rounded-lg text-xs font-bold shrink-0 mt-0.5 transition ${
                          opt.isCorrect
                            ? 'bg-emerald-500 text-white'
                            : 'bg-white border border-slate-300 text-slate-500 hover:bg-teal-50'
                        }`}
                      >
                        {opt.letter}
                      </button>
                      <textarea
                        value={opt.text}
                        onChange={(e) => setOption(i, 'text', e.target.value)}
                        rows={2}
                        className="flex-1 px-2 py-1 text-sm bg-transparent focus:outline-none resize-none font-mono"
                        placeholder={`Phương án ${opt.letter}...`}
                      />
                      {opt.isCorrect && (
                        <span className="text-emerald-600 text-xs font-bold shrink-0 mt-1">✓</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Correct answer for short/writing */}
            {(q.type === 'short_answer' || q.type === 'writing') && (
              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Đáp án</label>
                <input
                  value={q.correctAnswer || ''}
                  onChange={(e) => set('correctAnswer', e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>
            )}

            {/* Solution */}
            <div>
              <label className="block text-xs font-semibold text-slate-500 mb-1">Lời giải</label>
              <textarea
                value={q.solution}
                onChange={(e) => set('solution', e.target.value)}
                rows={3}
                className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-teal-500 resize-y"
                placeholder="Lời giải chi tiết (tùy chọn)..."
              />
            </div>
          </div>
        )}

        {/* Preview tab */}
        {tab === 'preview' && (
          <div className="px-6 py-5">
            <div className="flex gap-2 mb-4 flex-wrap">
              <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${typeColor(q.type)}`}>
                {typeLabel(q.type)}
              </span>
              <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${levelColor(q.level)}`}>
                {q.level}
              </span>
              <span className="text-xs px-2.5 py-1 rounded-full bg-slate-100 text-slate-600">
                Khối {q.grade} · {q.topic}
              </span>
            </div>
            <div className="mb-4 p-4 bg-slate-50 rounded-xl border border-slate-200">
              <MathContent html={q.text} imageMap={imageMap} className="text-slate-800 leading-relaxed" />
              <BankImagesBlock imageMap={imageMap} />
            </div>
            {q.options.length > 0 && (
              <div className="space-y-2 mb-4">
                {q.options.map((opt) => (
                  <div
                    key={opt.letter}
                    className={`flex items-start gap-3 p-3 rounded-xl border ${
                      opt.isCorrect ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200'
                    }`}
                  >
                    <span
                      className={`w-7 h-7 rounded-lg text-sm font-bold shrink-0 flex items-center justify-center ${
                        opt.isCorrect ? 'bg-emerald-500 text-white' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {opt.letter}
                    </span>
                    <MathContent html={opt.text} imageMap={imageMap} className="flex-1 text-sm text-slate-700 pt-0.5" />
                    {opt.isCorrect && <span className="text-emerald-600 text-xs font-bold">✓</span>}
                  </div>
                ))}
              </div>
            )}
            {q.correctAnswer && q.options.length === 0 && (
              <div className="mb-4 p-3 bg-emerald-50 border border-emerald-200 rounded-xl">
                <span className="text-xs font-bold text-emerald-700 mr-2">Đáp án:</span>
                <MathContent html={q.correctAnswer} imageMap={{}} className="inline text-emerald-800 text-sm" />
              </div>
            )}
            {q.solution && (
              <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl">
                <p className="text-xs font-bold text-blue-600 mb-1">Lời giải</p>
                <MathContent html={q.solution} imageMap={imageMap} className="text-blue-900 text-sm leading-relaxed" />
              </div>
            )}
          </div>
        )}

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-slate-100 bg-slate-50 rounded-b-2xl">
          <span className="text-xs text-slate-400">
            Cập nhật: {question.updatedAt.toLocaleDateString('vi-VN')}
          </span>
          <div className="flex gap-2">
            <button
              onClick={onClose}
              className="px-4 py-2 text-sm text-slate-600 border border-slate-200 rounded-xl hover:bg-slate-100 transition"
            >
              Hủy
            </button>
            <button
              onClick={handleSave}
              disabled={saving || !changed}
              className="flex items-center gap-2 px-5 py-2 bg-teal-600 text-white rounded-xl text-sm font-bold hover:bg-teal-700 disabled:bg-slate-200 disabled:text-slate-400 transition"
            >
              {saving ? (
                <>
                  <span className="animate-spin">⟳</span> Đang lưu...
                </>
              ) : (
                '💾 Lưu thay đổi'
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── UploadPanel ──────────────────────────────────────────────────────────────

function UploadPanel({
  user,
  onDone,
}: {
  user: User;
  onDone: () => void;
}) {
  const [grade, setGrade] = useState('');
  const [topic, setTopic] = useState('');
  const [level, setLevel] = useState<DifficultyLevel>('Nhận biết');
  const [parsing, setParsing] = useState(false);
  const [preview, setPreview] = useState<{
    file: File;
    questions: any[];
    mc: number;
    tf: number;
    sa: number;
    wr: number;
  } | null>(null);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (!grade || !topic.trim()) {
      alert('⚠️ Vui lòng nhập Khối và Chủ đề trước khi chọn file.');
      return;
    }
    setParsing(true);
    try {
      const examData = await parseWordToExam(file);
      const qs = examData.questions;
      setPreview({
        file,
        questions: qs,
        mc: qs.filter((q: any) => q.type === 'multiple_choice').length,
        tf: qs.filter((q: any) => q.type === 'true_false').length,
        sa: qs.filter((q: any) => q.type === 'short_answer').length,
        wr: qs.filter((q: any) => q.type === 'writing').length,
      });
    } catch (err) {
      alert('❌ Lỗi đọc file: ' + (err as Error).message);
    }
    setParsing(false);
  };

  const handleImport = async () => {
    if (!preview) return;
    setImporting(true);
    setProgress({ done: 0, total: preview.questions.length, phase: 'questions' });
    try {
      await importQuestionsToBank(
        preview.questions.map((q: any) => ({
          type: q.type as BankQuestionType,
          text: q.text,
          options: q.options || [],
          correctAnswer: q.correctAnswer ?? null,
          solution: q.solution || '',
          images: q.images || [],
        })),
        { teacherId: user.id, grade, topic: topic.trim(), level },
        (p) => setProgress(p)
      );
      alert(`✅ Đã lưu ${preview.questions.length} câu vào ngân hàng!`);
      setPreview(null);
      onDone();
    } catch (err) {
      alert('❌ Lỗi import: ' + (err as Error).message);
    }
    setImporting(false);
    setProgress(null);
  };

  if (importing && progress) {
    const pct = Math.round((progress.done / progress.total) * 100);
    return (
      <div className="bg-white rounded-2xl p-8 shadow-md text-center">
        <div className="text-5xl mb-4">📥</div>
        <p className="font-semibold text-slate-700 mb-3">
          Đang lưu câu hỏi {progress.done}/{progress.total}...
        </p>
        <div className="w-full bg-slate-100 rounded-full h-3 mb-2">
          <div
            className="bg-teal-500 h-3 rounded-full transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        <p className="text-sm text-slate-400">{pct}% — vui lòng không đóng trang</p>
      </div>
    );
  }

  if (preview) {
    return (
      <div className="space-y-4">
        <div className="bg-white rounded-2xl p-6 shadow-md">
          <h3 className="font-bold text-slate-800 mb-4">📋 Xác nhận import</h3>
          <div className="bg-teal-50 border border-teal-200 rounded-xl p-4 mb-4">
            <p className="font-semibold text-teal-800 mb-2">📄 {preview.file.name}</p>
            <div className="grid grid-cols-4 gap-3 mb-3">
              {[
                { label: 'Tổng', v: preview.questions.length, c: 'text-teal-700' },
                { label: 'Trắc nghiệm', v: preview.mc, c: 'text-blue-700' },
                { label: 'Đúng/Sai', v: preview.tf, c: 'text-green-700' },
                { label: 'Trả lời ngắn', v: preview.sa, c: 'text-orange-700' },
              ].map(({ label, v, c }) => (
                <div key={label} className="bg-white rounded-xl p-3 text-center">
                  <div className={`text-2xl font-bold ${c}`}>{v}</div>
                  <div className="text-xs text-slate-500">{label}</div>
                </div>
              ))}
            </div>
            <p className="text-sm text-slate-600">
              📌 Sẽ lưu vào: <strong>Khối {grade}</strong> · <strong>{topic}</strong> ·{' '}
              <strong>{level}</strong>
            </p>
          </div>
          <div className="flex gap-3">
            <button
              onClick={handleImport}
              className="flex-1 px-5 py-3 bg-teal-600 text-white rounded-xl font-bold hover:bg-teal-700 transition"
            >
              ✅ Xác nhận — Lưu {preview.questions.length} câu
            </button>
            <button
              onClick={() => setPreview(null)}
              className="px-5 py-3 border border-slate-200 rounded-xl text-slate-600 hover:bg-slate-50 transition"
            >
              Hủy
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl p-6 shadow-md">
        <h3 className="font-bold text-slate-800 mb-1">📤 Upload file Word (.docx) vào ngân hàng</h3>
        <p className="text-sm text-slate-500 mb-5">
          File Word với 3 phần câu hỏi theo chuẩn đề Toán. Đáp án nhận biết qua{' '}
          <strong>gạch chân</strong>.
        </p>

        {/* Step 1: Grade */}
        <div className="mb-4">
          <p className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">
            Bước 1 — Khối lớp
          </p>
          <div className="flex gap-2 flex-wrap">
            {GRADES.map((g) => (
              <button
                key={g}
                onClick={() => setGrade(g)}
                className={`px-4 py-2 rounded-xl text-sm font-bold border transition ${
                  grade === g
                    ? 'bg-teal-600 text-white border-teal-600 shadow-sm'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-teal-400 hover:text-teal-700'
                }`}
              >
                Khối {g}
              </button>
            ))}
          </div>
        </div>

        {/* Step 2: Topic */}
        <div className="mb-4">
          <p className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">
            Bước 2 — Chủ đề / Bài học
          </p>
          <input
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="VD: Hàm số bậc hai, Tam giác đồng dạng..."
            className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        {/* Step 3: Level */}
        <div className="mb-6">
          <p className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">
            Bước 3 — Mức độ mặc định
          </p>
          <div className="flex gap-2 flex-wrap">
            {LEVELS.map((l) => (
              <button
                key={l}
                onClick={() => setLevel(l)}
                className={`px-3 py-1.5 rounded-xl text-sm font-semibold border transition ${
                  level === l
                    ? 'bg-teal-600 text-white border-teal-600'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-teal-300'
                }`}
              >
                {l}
              </button>
            ))}
          </div>
        </div>

        {/* Step 4: File */}
        <div>
          <p className="text-xs font-bold text-slate-500 mb-2 uppercase tracking-wide">
            Bước 4 — Chọn file
          </p>
          <label
            className={`flex flex-col items-center gap-3 border-2 border-dashed rounded-2xl p-8 cursor-pointer transition ${
              !grade || !topic.trim()
                ? 'opacity-40 cursor-not-allowed border-slate-200'
                : 'border-teal-200 hover:border-teal-400 hover:bg-teal-50'
            }`}
          >
            <span className="text-4xl">{parsing ? '⏳' : '📂'}</span>
            <div className="text-center">
              <p className="font-semibold text-teal-700">
                {parsing ? 'Đang phân tích file...' : 'Chọn file Word (.docx)'}
              </p>
              {!grade || !topic.trim() ? (
                <p className="text-xs text-slate-400 mt-0.5">Hoàn thành các bước trên trước</p>
              ) : (
                <p className="text-xs text-slate-400 mt-0.5">Click để chọn hoặc kéo thả</p>
              )}
            </div>
            <input
              type="file"
              accept=".docx"
              disabled={!grade || !topic.trim() || parsing}
              onChange={handleFile}
              className="hidden"
            />
          </label>
        </div>
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

const QuestionBankTab: React.FC<QuestionBankTabProps> = ({
  user,
  classes,
  onCreateExam,
}) => {
  const [screen, setScreen] = useState<Screen>('browse');

  // Filter state
  const [filterGrade, setFilterGrade] = useState('');
  const [filterTopic, setFilterTopic] = useState('');
  const [filterLevel, setFilterLevel] = useState('');
  const [filterType, setFilterType] = useState('');

  // Data state
  const [questions, setQuestions] = useState<BankQuestion[]>([]);
  const [topics, setTopics] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);

  // Selection
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Expanded / editing
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingQ, setEditingQ] = useState<BankQuestion | null>(null);

  // Images cache: questionId → BankImage[]
  const [imageCache, setImageCache] = useState<Record<string, BankImage[]>>({});
  const [loadingImages, setLoadingImages] = useState<Set<string>>(new Set());

  // Exam builder modal
  const [showBuildExam, setShowBuildExam] = useState(false);
  const [examTitle, setExamTitle] = useState('Đề thi từ ngân hàng câu hỏi');
  const [examTimeLimit, setExamTimeLimit] = useState(45);
  const [buildingExam, setBuildingExam] = useState(false);

  // Load questions
  const loadQuestions = useCallback(async () => {
    setLoading(true);
    try {
      const qs = await getBankQuestions({
        teacherId: user.id,
        grade: filterGrade || undefined,
        topic: filterTopic || undefined,
        level: filterLevel || undefined,
        type: filterType || undefined,
      });
      setQuestions(qs);
      setSelected(new Set());
    } catch (err) {
      console.error(err);
    }
    setLoading(false);
  }, [user.id, filterGrade, filterTopic, filterLevel, filterType]);

  const loadTopics = useCallback(async () => {
    try {
      const ts = await getBankTopics(user.id, filterGrade || undefined);
      setTopics(ts);
    } catch {}
  }, [user.id, filterGrade]);

  useEffect(() => {
    loadQuestions();
  }, [loadQuestions]);

  useEffect(() => {
    loadTopics();
  }, [loadTopics]);

  // Load images when a question is expanded
  const ensureImages = async (q: BankQuestion) => {
    if (!q.images.length && imageCache[q.id]) return;
    if (loadingImages.has(q.id)) return;
    if (imageCache[q.id]) return;

    setLoadingImages((prev) => new Set(prev).add(q.id));
    try {
      const imgs = await loadQuestionImages(q.id);
      setImageCache((prev) => ({ ...prev, [q.id]: imgs }));
    } catch {}
    setLoadingImages((prev) => {
      const s = new Set(prev);
      s.delete(q.id);
      return s;
    });
  };

  const handleExpand = (q: BankQuestion) => {
    const newId = expandedId === q.id ? null : q.id;
    setExpandedId(newId);
    if (newId) ensureImages(q);
  };

  // Build imageMap for a question
  const getImageMap = (qId: string): Record<string, BankImage> => {
    const imgs = imageCache[qId] || [];
    return Object.fromEntries(imgs.map((img) => [img.id, img]));
  };

  // Delete question
  const handleDelete = async (q: BankQuestion) => {
    if (!confirm(`Xóa câu hỏi này?\n\n${q.text.replace(/<[^>]*>/g, '').slice(0, 100)}...`)) return;
    try {
      await deleteBankQuestion(q.id);
      setQuestions((prev) => prev.filter((x) => x.id !== q.id));
      setSelected((prev) => {
        const s = new Set(prev);
        s.delete(q.id);
        return s;
      });
    } catch (err) {
      alert('❌ Lỗi xóa: ' + (err as Error).message);
    }
  };

  // Save edited question
  const handleSaveEdit = async (updated: BankQuestion) => {
    await updateBankQuestion(updated.id, {
      grade: updated.grade,
      topic: updated.topic,
      level: updated.level,
      type: updated.type,
      text: updated.text,
      options: updated.options,
      correctAnswer: updated.correctAnswer,
      solution: updated.solution,
    });
    setQuestions((prev) => prev.map((q) => (q.id === updated.id ? updated : q)));
    setEditingQ(null);
  };

  // Toggle selection
  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const s = new Set(prev);
      s.has(id) ? s.delete(id) : s.add(id);
      return s;
    });
  };

  // Build exam from selected questions
  const handleBuildExam = async () => {
    const selectedQs = questions.filter((q) => selected.has(q.id));
    if (selectedQs.length === 0) {
      alert('⚠️ Chưa chọn câu nào!');
      return;
    }
    setBuildingExam(true);

    // Load images for all selected questions
    const loadedImages: Record<string, BankImage[]> = { ...imageCache };
    for (const q of selectedQs) {
      if (!loadedImages[q.id]) {
        loadedImages[q.id] = await loadQuestionImages(q.id);
        setImageCache((prev) => ({ ...prev, [q.id]: loadedImages[q.id] }));
      }
    }

    try {
      const examData = bankQuestionsToExamData(selectedQs, loadedImages);
      onCreateExam(examData, { title: examTitle, timeLimit: examTimeLimit });
      setShowBuildExam(false);
      setSelected(new Set());
    } catch (err) {
      alert('❌ Lỗi tạo đề: ' + (err as Error).message);
    }
    setBuildingExam(false);
  };

  // ── Render ────────────────────────────────────────────────────────────────

  if (screen === 'upload') {
    return (
      <div>
        <div className="flex items-center gap-4 mb-6">
          <button
            onClick={() => setScreen('browse')}
            className="flex items-center gap-2 px-4 py-2 bg-white rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 transition text-sm"
          >
            ← Quay lại
          </button>
          <h2 className="text-lg font-bold text-slate-800">Upload câu hỏi</h2>
        </div>
        <UploadPanel
          user={user}
          onDone={() => {
            setScreen('browse');
            loadQuestions();
            loadTopics();
          }}
        />
      </div>
    );
  }

  // ── Browse screen ────────────────────────────────────────────────────────

  const selectedCount = selected.size;

  return (
    <div>
      {/* Top bar */}
      <div className="flex items-center justify-between mb-5">
        <div>
          <h2 className="text-lg font-bold text-slate-800">🗄️ Ngân hàng câu hỏi</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            {questions.length} câu · Chọn câu để tạo đề online
          </p>
        </div>
        <button
          onClick={() => setScreen('upload')}
          className="flex items-center gap-2 px-4 py-2.5 bg-teal-600 text-white rounded-xl font-semibold text-sm hover:bg-teal-700 transition shadow-sm"
        >
          📤 Upload câu mới
        </button>
      </div>

      {/* Filter bar */}
      <div className="bg-white rounded-2xl p-4 shadow-md mb-4">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {/* Grade */}
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Khối</label>
            <select
              value={filterGrade}
              onChange={(e) => {
                setFilterGrade(e.target.value);
                setFilterTopic('');
              }}
              className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              <option value="">Tất cả</option>
              {GRADES.map((g) => (
                <option key={g} value={g}>
                  Khối {g}
                </option>
              ))}
            </select>
          </div>

          {/* Topic */}
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Chủ đề</label>
            <select
              value={filterTopic}
              onChange={(e) => setFilterTopic(e.target.value)}
              className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              <option value="">Tất cả</option>
              {topics.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          {/* Level */}
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Mức độ</label>
            <select
              value={filterLevel}
              onChange={(e) => setFilterLevel(e.target.value)}
              className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              <option value="">Tất cả</option>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>

          {/* Type */}
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Loại</label>
            <select
              value={filterType}
              onChange={(e) => setFilterType(e.target.value)}
              className="w-full px-3 py-2 border border-slate-200 rounded-xl text-sm bg-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            >
              <option value="">Tất cả</option>
              {TYPES.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Selection toolbar */}
      {questions.length > 0 && (
        <div className="bg-white rounded-2xl px-4 py-3 shadow-md mb-4 flex items-center gap-3 flex-wrap">
          <button
            onClick={() => setSelected(new Set(questions.map((q) => q.id)))}
            className="text-sm px-3 py-1.5 bg-teal-50 text-teal-700 border border-teal-200 rounded-lg hover:bg-teal-100 font-medium"
          >
            Chọn tất cả ({questions.length})
          </button>
          <button
            onClick={() => setSelected(new Set())}
            className="text-sm px-3 py-1.5 bg-slate-50 text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-100 font-medium"
          >
            Bỏ chọn
          </button>

          {selectedCount > 0 && (
            <button
              onClick={() => setShowBuildExam(true)}
              className="ml-auto flex items-center gap-2 px-5 py-2 bg-orange-500 text-white rounded-xl font-bold text-sm hover:bg-orange-600 transition shadow-sm"
            >
              🏗️ Tạo đề online ({selectedCount} câu)
            </button>
          )}
        </div>
      )}

      {/* Questions list */}
      {loading ? (
        <div className="bg-white rounded-2xl p-16 shadow-md text-center text-slate-400">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-teal-600 mx-auto mb-4" />
          <p>Đang tải câu hỏi...</p>
        </div>
      ) : questions.length === 0 ? (
        <div className="bg-white rounded-2xl p-16 shadow-md text-center text-slate-300">
          <div className="text-6xl mb-4">🗄️</div>
          <p className="text-slate-500 font-medium">Chưa có câu hỏi nào</p>
          <p className="text-sm text-slate-400 mt-1">
            Nhấn "Upload câu mới" để import từ file Word
          </p>
          <button
            onClick={() => setScreen('upload')}
            className="mt-4 px-5 py-2.5 bg-teal-600 text-white rounded-xl font-semibold text-sm hover:bg-teal-700 transition"
          >
            📤 Upload ngay
          </button>
        </div>
      ) : (
        <div className="space-y-2">
          {questions.map((q, idx) => {
            const isExpanded = expandedId === q.id;
            const isSelected = selected.has(q.id);
            const imgMap = getImageMap(q.id);
            const isLoadingImg = loadingImages.has(q.id);
            const plainText = q.text.replace(/<[^>]*>/g, '').replace(/\$[^$]*\$/g, '[CT]').trim();

            return (
              <div
                key={q.id}
                className={`bg-white rounded-2xl shadow-sm border transition-all ${
                  isSelected
                    ? 'border-teal-400 shadow-md'
                    : 'border-slate-100 hover:border-teal-200'
                }`}
              >
                {/* Question row */}
                <div className="flex items-start gap-3 px-4 py-3">
                  {/* Checkbox */}
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelect(q.id)}
                    className="mt-1.5 w-4 h-4 accent-teal-600 shrink-0 cursor-pointer"
                  />

                  {/* Number */}
                  <span className="text-xs text-slate-300 font-mono mt-1.5 shrink-0 w-6">
                    {idx + 1}
                  </span>

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${typeColor(q.type)}`}>
                        {typeLabel(q.type)}
                      </span>
                      <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${levelColor(q.level)}`}>
                        {q.level}
                      </span>
                      <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">
                        Khối {q.grade}
                      </span>
                      {q.topic && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-600">
                          {q.topic}
                        </span>
                      )}
                    </div>

                    {/* Preview text (collapsed) */}
                    {!isExpanded && (
                      <p className="text-sm text-slate-700 leading-relaxed line-clamp-2">
                        {plainText.length > 140
                          ? plainText.slice(0, 140) + '...'
                          : plainText}
                      </p>
                    )}

                    {/* Expanded content */}
                    {isExpanded && (
                      <div className="mt-2">
                        {isLoadingImg && (
                          <p className="text-xs text-slate-400 mb-2 flex items-center gap-1">
                            <span className="animate-spin">⟳</span> Đang tải hình...
                          </p>
                        )}
                        <div className="p-3 bg-slate-50 rounded-xl border border-slate-100 mb-3">
                          <MathContent
                            html={q.text}
                            imageMap={imgMap}
                            className="text-slate-800 text-sm leading-relaxed"
                          />
                          <BankImagesBlock imageMap={imgMap} />
                        </div>

                        {/* Options */}
                        {q.options.length > 0 && (
                          <div className="space-y-1.5 mb-3">
                            {q.options.map((opt) => (
                              <div
                                key={opt.letter}
                                className={`flex items-start gap-2.5 px-3 py-2 rounded-xl border text-sm ${
                                  opt.isCorrect
                                    ? 'border-emerald-300 bg-emerald-50'
                                    : 'border-slate-100 bg-white'
                                }`}
                              >
                                <span
                                  className={`w-6 h-6 rounded-lg text-xs font-bold shrink-0 flex items-center justify-center ${
                                    opt.isCorrect
                                      ? 'bg-emerald-500 text-white'
                                      : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {opt.letter}
                                </span>
                                <MathContent
                                  html={opt.text}
                                  imageMap={imgMap}
                                  className="flex-1 text-slate-700 pt-0.5"
                                />
                                {opt.isCorrect && (
                                  <span className="text-emerald-600 text-xs font-bold shrink-0">✓</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Correct answer */}
                        {q.correctAnswer && q.options.length === 0 && (
                          <div className="px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-xl text-sm mb-3">
                            <span className="font-bold text-emerald-700 mr-2">Đáp án:</span>
                            <MathContent
                              html={q.correctAnswer}
                              imageMap={{}}
                              className="inline text-emerald-800"
                            />
                          </div>
                        )}

                        {/* Solution */}
                        {q.solution && (
                          <div className="px-3 py-2 bg-blue-50 border border-blue-100 rounded-xl text-xs text-blue-700">
                            <span className="font-bold">Lời giải: </span>
                            <MathContent
                              html={q.solution}
                              imageMap={imgMap}
                              className="inline text-blue-800"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex gap-1 shrink-0">
                    <button
                      onClick={() => handleExpand(q)}
                      className="p-1.5 text-slate-300 hover:text-teal-600 hover:bg-teal-50 rounded-lg transition"
                      title="Xem chi tiết"
                    >
                      {isExpanded ? '🙈' : '👁️'}
                    </button>
                    <button
                      onClick={() => { ensureImages(q); setEditingQ({ ...q }); }}
                      className="p-1.5 text-slate-300 hover:text-amber-500 hover:bg-amber-50 rounded-lg transition"
                      title="Sửa câu hỏi"
                    >
                      ✏️
                    </button>
                    <button
                      onClick={() => handleDelete(q)}
                      className="p-1.5 text-slate-200 hover:text-red-500 hover:bg-red-50 rounded-lg transition"
                      title="Xóa câu hỏi"
                    >
                      🗑️
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Edit modal */}
      {editingQ && (
        <EditModal
          question={editingQ}
          imageMap={getImageMap(editingQ.id)}
          onSave={handleSaveEdit}
          onClose={() => setEditingQ(null)}
        />
      )}

      {/* ═══════════════════════════════════════════════════
          MA TRẬN ĐỀ THI MODAL
      ═══════════════════════════════════════════════════ */}
      {showBuildExam && (() => {
        const selectedQs = questions.filter((q) => selected.has(q.id));

        const LEVELS: DifficultyLevel[] = ['Nhận biết', 'Thông hiểu', 'Vận dụng', 'Vận dụng cao'];
        const COLS: { type: BankQuestionType; label: string; short: string; color: string }[] = [
          { type: 'multiple_choice', label: 'Trắc nghiệm', short: 'TN',  color: 'bg-blue-100 text-blue-700' },
          { type: 'true_false',      label: 'Đúng / Sai',  short: 'Đ/S', color: 'bg-green-100 text-green-700' },
          { type: 'short_answer',    label: 'Trả lời ngắn',short: 'TLN', color: 'bg-orange-100 text-orange-700' },
        ];
        const LEVEL_COLORS: Record<DifficultyLevel, string> = {
          'Nhận biết':    'bg-emerald-50 text-emerald-700',
          'Thông hiểu':   'bg-sky-50 text-sky-700',
          'Vận dụng':     'bg-amber-50 text-amber-700',
          'Vận dụng cao': 'bg-red-50 text-red-700',
        };

        // Matrix: level × type → list of questions
        const matrix: Record<string, BankQuestion[]> = {};
        const key = (level: string, type: string) => `${level}__${type}`;
        for (const q of selectedQs) {
          const k = key(q.level, q.type);
          if (!matrix[k]) matrix[k] = [];
          matrix[k].push(q);
        }

        const rowTotal = (level: DifficultyLevel) =>
          COLS.reduce((s, c) => s + (matrix[key(level, c.type)]?.length || 0), 0);
        const colTotal = (type: BankQuestionType) =>
          LEVELS.reduce((s, l) => s + (matrix[key(l, type)]?.length || 0), 0);
        const grandTotal = selectedQs.length;

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 overflow-y-auto">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl border border-slate-200 my-4">

              {/* Header */}
              <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100">
                <div>
                  <h3 className="font-bold text-slate-800 text-base">📊 Ma trận đề thi</h3>
                  <p className="text-xs text-slate-400 mt-0.5">{grandTotal} câu đã chọn · xem phân bổ theo loại & mức độ</p>
                </div>
                <button
                  onClick={() => setShowBuildExam(false)}
                  className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-xl transition"
                >✕</button>
              </div>

              <div className="px-6 py-5 space-y-5">

                {/* ─── MATRIX TABLE ─── */}
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-sm border-collapse">
                    <thead>
                      <tr className="bg-slate-50">
                        <th className="px-4 py-3 text-left text-xs font-semibold text-slate-500 border-b border-r border-slate-200 w-36">
                          Mức độ
                        </th>
                        {COLS.map((c) => (
                          <th key={c.type} className="px-3 py-3 text-center text-xs font-semibold text-slate-600 border-b border-r border-slate-200 last:border-r-0">
                            <span className={`px-2 py-0.5 rounded-full ${c.color}`}>{c.label}</span>
                          </th>
                        ))}
                        <th className="px-3 py-3 text-center text-xs font-semibold text-slate-500 border-b border-slate-200">
                          Tổng
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {LEVELS.map((level) => {
                        const rTotal = rowTotal(level);
                        if (rTotal === 0) return null;
                        return (
                          <tr key={level} className="hover:bg-slate-50/50 transition">
                            <td className="px-4 py-3 border-b border-r border-slate-100">
                              <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${LEVEL_COLORS[level]}`}>
                                {level}
                              </span>
                            </td>
                            {COLS.map((c) => {
                              const qs = matrix[key(level, c.type)] || [];
                              return (
                                <td key={c.type} className="px-3 py-3 text-center border-b border-r border-slate-100 last:border-r-0">
                                  {qs.length > 0 ? (
                                    <div className="group relative inline-block">
                                      <span className={`inline-flex items-center justify-center w-9 h-9 rounded-xl font-bold text-base cursor-pointer transition
                                        ${c.type === 'multiple_choice' ? 'bg-blue-100 text-blue-700 hover:bg-blue-200' :
                                          c.type === 'true_false' ? 'bg-green-100 text-green-700 hover:bg-green-200' :
                                          'bg-orange-100 text-orange-700 hover:bg-orange-200'}`}
                                      >
                                        {qs.length}
                                      </span>
                                      {/* Tooltip: list of questions in this cell */}
                                      <div className="absolute z-20 hidden group-hover:block bottom-full left-1/2 -translate-x-1/2 mb-2 w-72 bg-slate-800 text-white rounded-xl p-3 shadow-xl text-left">
                                        <p className="text-xs font-semibold text-slate-300 mb-2">
                                          {level} · {c.label} ({qs.length} câu)
                                        </p>
                                        <ul className="space-y-1 max-h-48 overflow-y-auto">
                                          {qs.map((q) => {
                                            const preview = q.text.replace(/<[^>]*>/g,'').replace(/\$[^$]*\$/g,'[CT]').trim();
                                            return (
                                              <li key={q.id} className="flex items-start gap-2">
                                                <button
                                                  onClick={() => {
                                                    setSelected((prev) => {
                                                      const s = new Set(prev);
                                                      s.delete(q.id);
                                                      return s;
                                                    });
                                                  }}
                                                  className="mt-0.5 shrink-0 text-red-400 hover:text-red-300 text-xs"
                                                  title="Bỏ câu này"
                                                >✕</button>
                                                <span className="text-xs text-slate-200 leading-snug line-clamp-2">
                                                  {preview.slice(0, 80)}{preview.length > 80 ? '…' : ''}
                                                </span>
                                              </li>
                                            );
                                          })}
                                        </ul>
                                        <p className="text-[10px] text-slate-400 mt-2">Click ✕ để bỏ từng câu</p>
                                      </div>
                                    </div>
                                  ) : (
                                    <span className="text-slate-200 text-xs">—</span>
                                  )}
                                </td>
                              );
                            })}
                            <td className="px-3 py-3 text-center border-b border-slate-100">
                              <span className="font-bold text-slate-700">{rTotal}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-slate-50">
                        <td className="px-4 py-3 text-xs font-bold text-slate-600 border-t border-r border-slate-200">
                          Tổng
                        </td>
                        {COLS.map((c) => {
                          const t = colTotal(c.type);
                          return (
                            <td key={c.type} className="px-3 py-3 text-center border-t border-r border-slate-200 last:border-r-0">
                              <span className={`font-bold ${t > 0 ? 'text-slate-700' : 'text-slate-300'}`}>{t || '—'}</span>
                            </td>
                          );
                        })}
                        <td className="px-3 py-3 text-center border-t border-slate-200">
                          <span className="font-bold text-teal-600 text-base">{grandTotal}</span>
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {/* Chú thích hover */}
                <p className="text-xs text-slate-400 flex items-center gap-1.5">
                  <span>💡</span> Hover vào ô số để xem danh sách câu · Click ✕ để bỏ bớt câu trước khi tạo đề
                </p>

                {/* ─── EXAM TITLE ─── */}
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">Tên đề thi</label>
                  <input
                    value={examTitle}
                    onChange={(e) => setExamTitle(e.target.value)}
                    className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
                    placeholder="VD: Đề kiểm tra 45 phút — Chương 2 Toán 12"
                  />
                </div>

                {/* ─── TIME LIMIT ─── */}
                <div>
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5">Thời gian làm bài</label>
                  <div className="flex items-center gap-2 flex-wrap">
                    {[15, 30, 45, 60, 90, 120].map((t) => (
                      <button
                        key={t}
                        onClick={() => setExamTimeLimit(t)}
                        className={`px-4 py-2 rounded-xl text-sm font-bold border transition ${
                          examTimeLimit === t
                            ? 'bg-teal-600 text-white border-teal-600 shadow-sm'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-teal-400'
                        }`}
                      >
                        {t} phút
                      </button>
                    ))}
                  </div>
                </div>

                <div className="bg-indigo-50 border border-indigo-100 rounded-xl px-4 py-3 text-xs text-indigo-700">
                  ✅ Bước tiếp theo: cấu hình thang điểm từng phần → tạo phòng thi giao lớp hoặc mở tự do
                </div>
              </div>

              {/* Footer */}
              <div className="flex gap-3 px-6 py-4 border-t border-slate-100">
                <button
                  onClick={() => setShowBuildExam(false)}
                  className="px-5 py-2.5 border border-slate-200 rounded-xl text-slate-600 hover:bg-slate-50 transition text-sm font-medium"
                >
                  Hủy
                </button>
                <button
                  onClick={handleBuildExam}
                  disabled={buildingExam || grandTotal === 0}
                  className="flex-1 flex items-center justify-center gap-2 px-5 py-2.5 bg-teal-600 text-white rounded-xl font-bold text-sm hover:bg-teal-700 disabled:bg-slate-300 disabled:cursor-not-allowed transition shadow-sm"
                >
                  {buildingExam ? (
                    <><span className="animate-spin inline-block">⟳</span> Đang xử lý...</>
                  ) : (
                    <>➡️ Tạo đề ({grandTotal} câu) — Cấu hình điểm</>
                  )}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default QuestionBankTab;
