import React, { useState, useEffect, useCallback } from 'react';
import { User, Role, Room, StudentInfo, Submission } from '../types';
import {
  auth,
  signInStudentWithGoogle,
  signOutUser,
  getRoomByCode,
  getRoomsForStudent,
  getStudentSubmission,
  getCurrentUser,
  getClass,
  ensureSignedIn,
} from '../services/firebaseService';
// ✅ Import các hàm multi-attempt (đã thêm vào firebaseService)
import {
  getStudentAttemptInfo,
  checkCanAttempt,
} from '../services/firebaseService';
import StudentHistory from './StudentHistory';

interface StudentPortalProps {
  onJoinRoom: (room: Room, student: StudentInfo, submissionId?: string) => void;
  onBack?: () => void;
}

type LoginMode = 'select' | 'google' | 'anonymous';
type ActiveTab = 'join' | 'history';
// Tab mới trong phần "Vào thi": phòng chưa thi / đã thi
type RoomTab = 'not_attempted' | 'attempted';

// Thông tin attempt của học sinh cho 1 phòng
interface RoomAttemptInfo {
  roomId: string;
  attemptCount: number;
  maxAttempts: number;
  bestScore: number | null;
  lastSubmission: Submission | null;
}

const StudentPortal: React.FC<StudentPortalProps> = ({ onJoinRoom, onBack }) => {
  const [loginMode, setLoginMode] = useState<LoginMode>('select');
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<ActiveTab>('join');
  const [roomTab, setRoomTab] = useState<RoomTab>('not_attempted');

  // Available rooms for student's classes
  const [availableRooms, setAvailableRooms] = useState<Room[]>([]);
  const [isLoadingRooms, setIsLoadingRooms] = useState(false);

  // ✅ MỚI: Attempt info per room
  const [attemptInfoMap, setAttemptInfoMap] = useState<Map<string, RoomAttemptInfo>>(new Map());
  const [isLoadingAttempts, setIsLoadingAttempts] = useState(false);

  // Room code input (manual fallback)
  const [roomCode, setRoomCode] = useState('');
  const [isJoining, setIsJoining] = useState(false);

  // Anonymous mode fields
  const [studentName, setStudentName] = useState('');
  const [className, setClassName] = useState('');

  // Resolved class names (from classIds)
  const [userClassNames, setUserClassNames] = useState<string[]>([]);

  // ── Helpers ──
  const resolveClassNames = useCallback(async (user: User) => {
    if (!user.classIds || user.classIds.length === 0) return;
    const names: string[] = [];
    for (const classId of user.classIds) {
      const cls = await getClass(classId);
      if (cls) names.push(cls.name);
    }
    setUserClassNames(names);
  }, []);

  // ✅ Fetch attempt info for all rooms
  const fetchAttemptInfoForRooms = useCallback(async (rooms: Room[], userId: string) => {
    if (rooms.length === 0) return;
    setIsLoadingAttempts(true);
    try {
      const newMap = new Map<string, RoomAttemptInfo>();
      await Promise.all(
        rooms.map(async (room) => {
          try {
            const info = await getStudentAttemptInfo(room.id, userId);
            newMap.set(room.id, {
              roomId: room.id,
              attemptCount: info.attemptCount,
              maxAttempts: room.settings?.maxAttempts ?? 1,
              bestScore: info.bestScore,
              lastSubmission: info.lastSubmission,
            });
          } catch (err) {
            console.warn(`fetchAttemptInfo failed for room ${room.id}:`, err);
            newMap.set(room.id, {
              roomId: room.id,
              attemptCount: 0,
              maxAttempts: room.settings?.maxAttempts ?? 1,
              bestScore: null,
              lastSubmission: null,
            });
          }
        })
      );
      setAttemptInfoMap(newMap);
    } finally {
      setIsLoadingAttempts(false);
    }
  }, []);

  const fetchAvailableRooms = useCallback(async (user: User) => {
    if (!user.classIds || user.classIds.length === 0) return;
    setIsLoadingRooms(true);
    try {
      const rooms = await getRoomsForStudent(user.classIds);
      setAvailableRooms(rooms);
      // Fetch attempt info right after fetching rooms
      await fetchAttemptInfoForRooms(rooms, user.id);
    } catch (err) {
      console.error('fetchAvailableRooms error:', err);
    } finally {
      setIsLoadingRooms(false);
    }
  }, [fetchAttemptInfoForRooms]);

  // ── Auth listener ──
  useEffect(() => {
    const unsubscribe = auth.onAuthStateChanged(async (firebaseUser) => {
      if (firebaseUser && !firebaseUser.isAnonymous) {
        try {
          const user = await getCurrentUser();
          if (user && user.role === Role.STUDENT) {
            setCurrentUser(user);
            await resolveClassNames(user);
            if (user.isApproved) await fetchAvailableRooms(user);
            setLoginMode('google');
          }
        } catch (err) {
          console.error('Auth state error:', err);
        }
      }
      setIsLoading(false);
    });
    return () => unsubscribe();
  }, [resolveClassNames, fetchAvailableRooms]);

  const handleBackToSelect = () => {
    setLoginMode('select');
    setRoomCode('');
    setStudentName('');
    setClassName('');
  };

  const handleGoogleLogin = async () => {
    try {
      const user = await signInStudentWithGoogle();
      if (user) {
        setCurrentUser(user);
        await resolveClassNames(user);
        if (user.isApproved) await fetchAvailableRooms(user);
        setLoginMode('google');
      }
    } catch (err) {
      console.error('Login error:', err);
      alert('Đăng nhập thất bại. Vui lòng thử lại.');
    }
  };

  const handleLogout = async () => {
    try {
      await signOutUser();
      setCurrentUser(null);
      setUserClassNames([]);
      setAvailableRooms([]);
      setAttemptInfoMap(new Map());
      setLoginMode('select');
      setRoomCode('');
    } catch (err) {
      console.error('Logout error:', err);
    }
  };

  // ✅ Join room từ danh sách — có kiểm tra multi-attempt
  const handleJoinRoomDirect = async (room: Room) => {
    if (!currentUser) return;
    setIsJoining(true);
    try {
      let studentClassName: string | undefined = userClassNames[0];
      if (room.classId && currentUser.classIds) {
        const idx = currentUser.classIds.indexOf(room.classId);
        if (idx >= 0 && idx < userClassNames.length) studentClassName = userClassNames[idx];
      }

      const studentInfo: StudentInfo = {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        avatar: currentUser.avatar,
        className: studentClassName,
      };

      // ✅ Kiểm tra số lần thi còn lại
      const attemptCheck = await checkCanAttempt(room, currentUser.id);
      if (!attemptCheck.canAttempt) {
        alert(`⛔ ${attemptCheck.reason}`);
        return;
      }

      // Lấy submission đang dở dang (in_progress) nếu có
      const existing = await getStudentSubmission(room.id, currentUser.id);
      const inProgressId = existing?.status === 'in_progress' ? existing.id : undefined;

      onJoinRoom(room, studentInfo, inProgressId);
    } catch (err) {
      console.error('Join room direct error:', err);
      alert('❌ Có lỗi xảy ra. Vui lòng thử lại!');
    } finally {
      setIsJoining(false);
    }
  };

  // ── Join room via manual code (Google mode) ──
  const handleJoinRoomGoogle = async () => {
    if (!roomCode.trim()) { alert('⚠️ Vui lòng nhập mã phòng!'); return; }
    if (!currentUser)     { alert('⚠️ Vui lòng đăng nhập trước!'); return; }

    if (currentUser.role !== Role.STUDENT) {
      alert('⚠️ Tài khoản này không phải HỌC SINH.\n\nVui lòng đăng xuất và đăng nhập ở Cổng Giáo viên.');
      return;
    }
    if (!currentUser.isApproved) {
      alert('⚠️ Tài khoản của bạn chưa được Admin duyệt!\n\nVui lòng chờ Admin duyệt tài khoản.');
      return;
    }
    if (!currentUser.classIds || currentUser.classIds.length === 0) {
      alert('⚠️ Bạn chưa được thêm vào lớp nào!\n\nVui lòng liên hệ giáo viên để được thêm vào lớp.');
      return;
    }

    setIsJoining(true);
    try {
      const room = await getRoomByCode(roomCode.trim().toUpperCase());
      if (!room)                                             { alert('❌ Không tìm thấy phòng thi với mã này!'); return; }
      if (room.status === 'closed')                          { alert('❌ Phòng thi đã đóng!'); return; }
      if (room.status === 'waiting' && !room.allowLateJoin)  { alert('❌ Phòng thi chưa bắt đầu!'); return; }

      // Kiểm tra thời gian mở/đóng
      const now = Date.now();
      if (room.opensAt && now < new Date(room.opensAt).getTime()) {
        alert(`⏳ Phòng thi chưa mở!\nSẽ mở lúc: ${new Date(room.opensAt).toLocaleString('vi-VN')}`);
        return;
      }
      if (room.closesAt && now >= new Date(room.closesAt).getTime()) {
        alert(`⛔ Phòng thi đã hết giờ!\nĐã đóng lúc: ${new Date(room.closesAt).toLocaleString('vi-VN')}`);
        return;
      }

      // Kiểm tra lớp
      if (room.classId && !currentUser.classIds?.includes(room.classId)) {
        alert(`❌ Bạn không thuộc lớp "${room.className || 'này'}"!\n\nPhòng thi này chỉ dành cho học sinh trong lớp.`);
        return;
      }

      // ✅ Kiểm tra số lần thi
      const attemptCheck = await checkCanAttempt(room, currentUser.id);
      if (!attemptCheck.canAttempt) {
        alert(`⛔ ${attemptCheck.reason}`);
        return;
      }

      let studentClassName: string | undefined = userClassNames[0];
      if (room.classId && currentUser.classIds) {
        const classIndex = currentUser.classIds.indexOf(room.classId);
        if (classIndex >= 0 && classIndex < userClassNames.length) {
          studentClassName = userClassNames[classIndex];
        }
      }

      const studentInfo: StudentInfo = {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        avatar: currentUser.avatar,
        className: studentClassName,
      };

      const existing = await getStudentSubmission(room.id, currentUser.id);
      const inProgressId = existing?.status === 'in_progress' ? existing.id : undefined;

      onJoinRoom(room, studentInfo, inProgressId);
    } catch (err) {
      console.error('Join room error:', err);
      alert('❌ Có lỗi xảy ra. Vui lòng thử lại!');
    } finally {
      setIsJoining(false);
    }
  };

  // ── Join room (Anonymous) ──
  const handleJoinRoomAnonymous = async () => {
    if (!roomCode.trim())    { alert('⚠️ Vui lòng nhập mã phòng!'); return; }
    if (!studentName.trim()) { alert('⚠️ Vui lòng nhập họ tên!'); return; }

    setIsJoining(true);
    try {
      await ensureSignedIn();
      const uid = auth.currentUser?.uid;
      if (!uid) throw new Error('Anonymous auth failed');

      const room = await getRoomByCode(roomCode.trim().toUpperCase());
      if (!room) { alert('❌ Không tìm thấy phòng thi với mã này!'); return; }

      if (!room.allowAnonymous) {
        alert('⚠️ Phòng này yêu cầu đăng nhập Google!\n\nVui lòng quay lại và chọn "Đăng nhập Google".');
        return;
      }

      if (room.status === 'closed')                         { alert('❌ Phòng thi đã đóng!'); return; }
      if (room.status === 'waiting' && !room.allowLateJoin) { alert('❌ Phòng thi chưa bắt đầu!'); return; }

      const now = Date.now();
      if (room.opensAt && now < new Date(room.opensAt).getTime()) {
        alert(`⏳ Phòng thi chưa mở!\nSẽ mở lúc: ${new Date(room.opensAt).toLocaleString('vi-VN')}`);
        return;
      }
      if (room.closesAt && now >= new Date(room.closesAt).getTime()) {
        alert(`⛔ Phòng thi đã hết giờ!\nĐã đóng lúc: ${new Date(room.closesAt).toLocaleString('vi-VN')}`);
        return;
      }

      // Kiểm tra số lần thi cho thi tự do
      const attemptCheck = await checkCanAttempt(room, uid);
      if (!attemptCheck.canAttempt) {
        alert(`⛔ ${attemptCheck.reason}`);
        return;
      }

      const anonymousStudent: StudentInfo = {
        id: uid,
        name: studentName.trim(),
        className: className.trim() || undefined,
      };

      onJoinRoom(room, anonymousStudent);
    } catch (err) {
      console.error('Join room error:', err);
      alert('❌ Có lỗi xảy ra. Vui lòng thử lại!\n\n' + (err as Error)?.message);
    } finally {
      setIsJoining(false);
    }
  };

  // ─── Tách phòng theo trạng thái attempt ────────────────────────
  const notAttemptedRooms = availableRooms.filter((room) => {
    const info = attemptInfoMap.get(room.id);
    if (!info) return true; // chưa load xong → hiển thị ở "chưa thi"
    const max = info.maxAttempts;
    if (max === 0) return true; // không giới hạn → luôn hiện ở "chưa thi"
    return info.attemptCount < max;
  });

  const attemptedRooms = availableRooms.filter((room) => {
    const info = attemptInfoMap.get(room.id);
    if (!info) return false;
    return info.attemptCount > 0;
  });

  // ═══════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-teal-50 to-teal-100">
        <div className="text-center">
          <div className="animate-spin rounded-full h-16 w-16 border-4 border-teal-500 border-t-transparent mx-auto mb-4" />
          <p className="text-teal-700">Đang kiểm tra...</p>
        </div>
      </div>
    );
  }

  // ── CHỌN PHƯƠNG THỨC ĐĂNG NHẬP ──
  if (loginMode === 'select' && !currentUser) {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-4"
        style={{ background: 'linear-gradient(135deg, #f0fdfa 0%, #ccfbf1 50%, #99f6e4 100%)' }}
      >
        <div className="max-w-lg w-full">
          {onBack && (
            <button
              onClick={onBack}
              className="mb-6 flex items-center gap-2 text-teal-700 hover:text-teal-900 font-medium transition"
            >
              ← Trang chủ
            </button>
          )}

          <div className="text-center mb-10">
            <div className="text-8xl mb-4">🎓</div>
            <h1 className="text-4xl font-bold text-teal-900 mb-2">Cổng Học Sinh</h1>
            <p className="text-teal-600 text-lg">Chọn cách vào phòng thi</p>
          </div>

          <div className="space-y-4">
            <button
              onClick={() => setLoginMode('google')}
              className="w-full bg-white rounded-2xl p-6 shadow-xl hover:shadow-2xl transition transform hover:scale-105 text-left flex items-center gap-5"
            >
              <div
                className="w-16 h-16 rounded-2xl flex items-center justify-center text-3xl flex-shrink-0"
                style={{ background: 'linear-gradient(135deg, #4285F4 0%, #34A853 50%, #FBBC05 75%, #EA4335 100%)' }}
              >
                🔐
              </div>
              <div className="flex-1">
                <h2 className="text-xl font-bold text-gray-900">Đăng nhập Google</h2>
                <p className="text-gray-500">Dùng tài khoản Google • Lưu kết quả lâu dài</p>
              </div>
              <div className="text-teal-500 text-2xl">→</div>
            </button>

            <button
              onClick={() => setLoginMode('anonymous')}
              className="w-full bg-white rounded-2xl p-6 shadow-xl hover:shadow-2xl transition transform hover:scale-105 text-left flex items-center gap-5"
            >
              <div
                className="w-16 h-16 rounded-2xl flex items-center justify-center text-3xl flex-shrink-0"
                style={{ background: 'linear-gradient(135deg, #f97316 0%, #ea580c 100%)' }}
              >
                ✍️
              </div>
              <div className="flex-1">
                <h2 className="text-xl font-bold text-gray-900">Thi tự do</h2>
                <p className="text-gray-500">Chỉ cần nhập tên • Không cần tài khoản</p>
              </div>
              <div className="text-orange-500 text-2xl">→</div>
            </button>
          </div>

          <p className="text-center text-teal-600 mt-8 text-sm">
            💡 Chế độ "Thi tự do" chỉ khả dụng nếu giáo viên bật tính năng này
          </p>
        </div>
      </div>
    );
  }

  // ── THI TỰ DO ──
  if (loginMode === 'anonymous') {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-4"
        style={{ background: 'linear-gradient(135deg, #fff7ed 0%, #ffedd5 50%, #fed7aa 100%)' }}
      >
        <div className="max-w-md w-full">
          <div className="bg-white rounded-3xl shadow-2xl p-8">
            <div className="text-center mb-6">
              <div className="text-6xl mb-3">✍️</div>
              <h1 className="text-2xl font-bold text-gray-900">Thi tự do</h1>
              <p className="text-gray-500 mt-1 text-sm">Nhập thông tin để vào thi</p>
            </div>

            <div className="space-y-4 mb-6">
              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">
                  Mã phòng thi <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={roomCode}
                  onChange={e => setRoomCode(e.target.value.toUpperCase())}
                  placeholder="VD: ABC123"
                  className="w-full px-4 py-3 border-2 border-gray-300 rounded-xl focus:border-orange-500 focus:outline-none font-mono text-xl text-center tracking-widest uppercase"
                  maxLength={6}
                  disabled={isJoining}
                />
              </div>

              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">
                  Họ và tên <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={studentName}
                  onChange={e => setStudentName(e.target.value)}
                  placeholder="Nguyễn Văn A"
                  className="w-full px-4 py-3 border-2 border-gray-300 rounded-xl focus:border-orange-500 focus:outline-none"
                  disabled={isJoining}
                />
              </div>

              <div>
                <label className="block text-sm font-semibold text-gray-700 mb-1">
                  Lớp (tùy chọn)
                </label>
                <input
                  type="text"
                  value={className}
                  onChange={e => setClassName(e.target.value)}
                  placeholder="VD: 10A1"
                  className="w-full px-4 py-3 border-2 border-gray-300 rounded-xl focus:border-orange-500 focus:outline-none"
                  disabled={isJoining}
                />
              </div>
            </div>

            <button
              onClick={handleJoinRoomAnonymous}
              disabled={isJoining || !roomCode.trim() || !studentName.trim()}
              className="w-full py-4 rounded-xl font-bold text-white text-lg transition transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
              style={{ background: 'linear-gradient(135deg, #f97316 0%, #ea580c 100%)' }}
            >
              {isJoining
                ? <span className="flex items-center justify-center gap-2"><div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white" />Đang kiểm tra...</span>
                : '🚀 Vào Phòng Thi'}
            </button>

            <button
              onClick={handleBackToSelect}
              className="w-full mt-3 py-3 rounded-xl font-medium text-gray-600 hover:bg-gray-100 transition"
            >
              ← Quay lại
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── ĐĂNG NHẬP GOOGLE (chưa có user) ──
  if (loginMode === 'google' && !currentUser) {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-4"
        style={{ background: 'linear-gradient(135deg, #f0fdfa 0%, #ccfbf1 50%, #99f6e4 100%)' }}
      >
        <div className="max-w-md w-full">
          <div className="bg-white rounded-3xl shadow-2xl p-8">
            <div className="text-center mb-8">
              <div className="text-6xl mb-3">🔐</div>
              <h1 className="text-2xl font-bold text-gray-900">Đăng nhập học sinh</h1>
              <p className="text-gray-500 mt-1 text-sm">Dùng tài khoản Google để tiếp tục</p>
            </div>

            <button
              onClick={handleGoogleLogin}
              className="w-full flex items-center justify-center gap-3 py-4 px-6 bg-white border-2 border-gray-300 rounded-xl hover:border-teal-500 hover:shadow-lg transition font-semibold text-gray-700"
            >
              <GoogleIcon />
              Đăng nhập với Google
            </button>

            <button
              onClick={handleBackToSelect}
              className="w-full mt-3 py-3 rounded-xl font-medium text-gray-600 hover:bg-gray-100 transition"
            >
              ← Quay lại
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── ĐÃ ĐĂNG NHẬP GOOGLE ──
  if (loginMode === 'google' && currentUser) {
    const hasClass = userClassNames.length > 0;

    return (
      <div
        className="min-h-screen p-4"
        style={{ background: 'linear-gradient(135deg, #f0fdfa 0%, #ccfbf1 50%, #e0f7f3 100%)' }}
      >
        <div className="max-w-2xl mx-auto">
          {onBack && (
            <button
              onClick={onBack}
              className="mb-4 flex items-center gap-2 text-teal-700 hover:text-teal-900 font-medium transition"
            >
              ← Trang chủ
            </button>
          )}

          {/* User info card */}
          <div className="bg-white rounded-2xl shadow-lg p-5 mb-5">
            <div className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                {currentUser.avatar
                  ? <img src={currentUser.avatar} alt="" className="w-14 h-14 rounded-full border-2 border-teal-200" />
                  : <div className="w-14 h-14 rounded-full bg-gradient-to-br from-teal-400 to-teal-600 flex items-center justify-center text-white text-xl font-bold">
                      {currentUser.name.charAt(0).toUpperCase()}
                    </div>
                }
                <div>
                  <h2 className="text-lg font-bold text-gray-800">{currentUser.name}</h2>
                  {hasClass
                    ? <p className="text-sm text-teal-600 mt-0.5">📚 {userClassNames.join(' • ')}</p>
                    : <p className="text-sm text-gray-400">{currentUser.email}</p>
                  }
                  <div className="flex gap-2 mt-1.5">
                    <span className="px-2.5 py-0.5 bg-green-100 text-green-700 rounded-full text-xs font-medium">✓ Đã duyệt</span>
                    {hasClass
                      ? <span className="px-2.5 py-0.5 bg-blue-100 text-blue-700 rounded-full text-xs font-medium">✓ Có lớp</span>
                      : <span className="px-2.5 py-0.5 bg-yellow-100 text-yellow-700 rounded-full text-xs font-medium">⚠ Chưa có lớp</span>
                    }
                  </div>
                </div>
              </div>
              <button
                onClick={handleLogout}
                className="px-3 py-2 text-sm text-gray-500 hover:bg-gray-100 rounded-lg transition"
              >
                Đăng xuất
              </button>
            </div>

            {!hasClass && (
              <div className="mt-4 p-3 bg-yellow-50 border border-yellow-300 rounded-xl text-sm text-yellow-800">
                ⚠️ Bạn chưa được thêm vào lớp nào. Vui lòng liên hệ giáo viên để được thêm vào lớp.
              </div>
            )}
          </div>

          {/* Main tab bar: Vào thi / Lịch sử */}
          <div className="flex bg-white rounded-2xl shadow-lg p-1.5 mb-5 gap-1.5">
            <button
              onClick={() => setActiveTab('join')}
              className={`flex-1 py-3 rounded-xl font-semibold text-sm transition flex items-center justify-center gap-2 ${
                activeTab === 'join'
                  ? 'bg-gradient-to-r from-teal-500 to-teal-600 text-white shadow'
                  : 'text-gray-500 hover:bg-gray-50'
              }`}
            >
              🏠 Vào thi
            </button>
            <button
              onClick={() => setActiveTab('history')}
              className={`flex-1 py-3 rounded-xl font-semibold text-sm transition flex items-center justify-center gap-2 ${
                activeTab === 'history'
                  ? 'bg-gradient-to-r from-purple-500 to-purple-600 text-white shadow'
                  : 'text-gray-500 hover:bg-gray-50'
              }`}
            >
              📋 Lịch sử bài làm
            </button>
          </div>

          {/* ── Tab: Vào thi ── */}
          {activeTab === 'join' && (
            <div className="space-y-4">

              {/* Danh sách phòng thi */}
              <div className="bg-white rounded-2xl shadow-xl p-6">
                <div className="flex items-center justify-between mb-4">
                  <h2 className="font-bold text-gray-800 flex items-center gap-2">
                    📌 Phòng thi của bạn
                    {isLoadingRooms && (
                      <span className="animate-spin inline-block text-teal-500">↻</span>
                    )}
                  </h2>
                  <button
                    onClick={() => currentUser && fetchAvailableRooms(currentUser)}
                    disabled={isLoadingRooms}
                    className="text-xs text-teal-600 hover:text-teal-800 flex items-center gap-1 disabled:opacity-40"
                  >
                    {isLoadingRooms ? <span className="animate-spin inline-block">↻</span> : '↻'} Làm mới
                  </button>
                </div>

                {isLoadingRooms ? (
                  <div className="py-8 text-center">
                    <div className="animate-spin rounded-full h-8 w-8 border-4 border-teal-500 border-t-transparent mx-auto mb-2" />
                    <p className="text-sm text-gray-400">Đang tải...</p>
                  </div>
                ) : availableRooms.length === 0 ? (
                  <div className="py-8 text-center text-gray-400">
                    <div className="text-4xl mb-2">🔍</div>
                    <p className="text-sm">Không có phòng thi nào đang mở cho lớp của bạn</p>
                  </div>
                ) : (
                  <>
                    {/* ── Tab phòng: Chưa thi / Đã thi ── */}
                    <div className="flex bg-gray-100 rounded-xl p-1 mb-4 gap-1">
                      <button
                        onClick={() => setRoomTab('not_attempted')}
                        className={`flex-1 py-2 rounded-lg text-sm font-semibold transition flex items-center justify-center gap-1.5 ${
                          roomTab === 'not_attempted'
                            ? 'bg-white shadow text-teal-700'
                            : 'text-gray-500 hover:text-gray-700'
                        }`}
                      >
                        🟢 Chưa thi
                        <span className={`px-1.5 py-0.5 rounded-full text-xs font-bold ${
                          roomTab === 'not_attempted' ? 'bg-teal-100 text-teal-700' : 'bg-gray-200 text-gray-500'
                        }`}>
                          {notAttemptedRooms.length}
                        </span>
                      </button>
                      <button
                        onClick={() => setRoomTab('attempted')}
                        className={`flex-1 py-2 rounded-lg text-sm font-semibold transition flex items-center justify-center gap-1.5 ${
                          roomTab === 'attempted'
                            ? 'bg-white shadow text-purple-700'
                            : 'text-gray-500 hover:text-gray-700'
                        }`}
                      >
                        📝 Đã thi
                        <span className={`px-1.5 py-0.5 rounded-full text-xs font-bold ${
                          roomTab === 'attempted' ? 'bg-purple-100 text-purple-700' : 'bg-gray-200 text-gray-500'
                        }`}>
                          {attemptedRooms.length}
                        </span>
                      </button>
                    </div>

                    {/* ── Danh sách phòng theo tab ── */}
                    {roomTab === 'not_attempted' && (
                      <div className="space-y-2">
                        {notAttemptedRooms.length === 0 ? (
                          <div className="py-6 text-center text-gray-400">
                            <div className="text-3xl mb-2">✅</div>
                            <p className="text-sm">Bạn đã hoàn thành tất cả phòng thi đang mở!</p>
                          </div>
                        ) : (
                          notAttemptedRooms.map(room => {
                            const info = attemptInfoMap.get(room.id);
                            return (
                              <RoomCard
                                key={room.id}
                                room={room}
                                attemptInfo={info}
                                mode="not_attempted"
                                onJoin={() => handleJoinRoomDirect(room)}
                                disabled={isJoining || isLoadingAttempts}
                              />
                            );
                          })
                        )}
                      </div>
                    )}

                    {roomTab === 'attempted' && (
                      <div className="space-y-2">
                        {attemptedRooms.length === 0 ? (
                          <div className="py-6 text-center text-gray-400">
                            <div className="text-3xl mb-2">📋</div>
                            <p className="text-sm">Bạn chưa thi ở phòng nào</p>
                          </div>
                        ) : (
                          attemptedRooms.map(room => {
                            const info = attemptInfoMap.get(room.id);
                            const max = info?.maxAttempts ?? 1;
                            const count = info?.attemptCount ?? 0;
                            const canRetry = max === 0 || count < max;
                            return (
                              <RoomCard
                                key={room.id}
                                room={room}
                                attemptInfo={info}
                                mode="attempted"
                                onJoin={canRetry ? () => handleJoinRoomDirect(room) : undefined}
                                disabled={isJoining || isLoadingAttempts}
                              />
                            );
                          })
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Nhập mã thủ công */}
              <div className="bg-white rounded-2xl shadow-xl p-6">
                <h2 className="font-bold text-gray-800 mb-4 flex items-center gap-2">
                  🔑 Nhập mã phòng thủ công
                </h2>
                <div className="mb-4">
                  <input
                    type="text"
                    value={roomCode}
                    onChange={e => setRoomCode(e.target.value.toUpperCase())}
                    onKeyDown={e => e.key === 'Enter' && handleJoinRoomGoogle()}
                    placeholder="ABC123"
                    maxLength={6}
                    className="w-full px-4 py-4 text-3xl text-center font-mono font-bold border-2 border-gray-300 rounded-xl focus:border-teal-500 focus:ring-4 focus:ring-teal-200 focus:outline-none uppercase tracking-[0.3em]"
                    disabled={isJoining}
                  />
                </div>
                <button
                  onClick={handleJoinRoomGoogle}
                  disabled={isJoining || !roomCode.trim() || !hasClass}
                  className="w-full py-3 rounded-xl font-bold text-white transition transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
                  style={{ background: 'linear-gradient(135deg, #14b8a6 0%, #0d9488 100%)' }}
                >
                  {isJoining ? (
                    <span className="flex items-center justify-center gap-2">
                      <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white" />
                      Đang kiểm tra...
                    </span>
                  ) : '🚀 Vào Phòng Thi'}
                </button>
              </div>
            </div>
          )}

          {/* ── Tab: Lịch sử ── */}
          {activeTab === 'history' && (
            <StudentHistory student={currentUser} />
          )}

        </div>
      </div>
    );
  }

  return null;
};

// ═══════════════════════════════════════════
// RoomCard
// ═══════════════════════════════════════════
const RoomCard: React.FC<{
  room: Room;
  attemptInfo?: RoomAttemptInfo;
  mode: 'not_attempted' | 'attempted';
  onJoin?: () => void;
  disabled?: boolean;
}> = ({ room, attemptInfo, mode, onJoin, disabled }) => {
  const statusBadge =
    room.status === 'active'
      ? { label: '🟢 Đang thi', cls: 'bg-green-100 text-green-700' }
      : { label: '🟡 Chờ mở', cls: 'bg-yellow-100 text-yellow-700' };

  const closesAt = room.closesAt ? new Date(room.closesAt) : null;

  const maxAttempts = attemptInfo?.maxAttempts ?? 1;
  const attemptCount = attemptInfo?.attemptCount ?? 0;
  const bestScore = attemptInfo?.bestScore;
  const lastSub = attemptInfo?.lastSubmission;

  const canRetry = onJoin !== undefined;
  const attemptsLeft = maxAttempts === 0 ? null : maxAttempts - attemptCount;

  // Hiển thị badge số lần thi
  const renderAttemptBadge = () => {
    if (maxAttempts === 1) return null; // không cần hiển thị nếu chỉ 1 lần
    if (maxAttempts === 0) {
      return (
        <span className="px-2 py-0.5 bg-orange-100 text-orange-700 rounded-full text-xs font-semibold">
          ♾ Không giới hạn
        </span>
      );
    }
    return (
      <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${
        attemptsLeft === 0
          ? 'bg-gray-100 text-gray-500'
          : 'bg-blue-100 text-blue-700'
      }`}>
        {attemptsLeft === 0
          ? `✅ Hết ${maxAttempts}/${maxAttempts} lần`
          : `🔄 Còn ${attemptsLeft}/${maxAttempts} lần`
        }
      </span>
    );
  };

  return (
    <div className={`border-2 rounded-xl p-4 transition ${
      mode === 'attempted'
        ? 'border-purple-100 bg-purple-50/30 hover:border-purple-300'
        : 'border-gray-100 hover:border-teal-300'
    }`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className="font-bold text-gray-800 truncate">{room.examTitle}</span>
            <span className={`px-2 py-0.5 rounded-full text-xs font-semibold flex-shrink-0 ${statusBadge.cls}`}>
              {statusBadge.label}
            </span>
            {renderAttemptBadge()}
          </div>

          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-gray-500 mb-1">
            <span>🔑 {room.code}</span>
            <span>⏱ {room.timeLimit} phút</span>
            {room.className && <span>🏫 {room.className}</span>}
            {closesAt && (
              <span>🕐 Đóng lúc {closesAt.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}</span>
            )}
          </div>

          {/* ✅ Thông tin đã thi (chỉ hiển thị trong tab "Đã thi") */}
          {mode === 'attempted' && attemptCount > 0 && (
            <div className="mt-2 p-2 bg-white rounded-lg border border-purple-100 text-xs space-y-1">
              <div className="flex items-center gap-3 flex-wrap">
                <span className="flex items-center gap-1 text-purple-700 font-semibold">
                  📝 Đã thi: <strong>{attemptCount}</strong> lần
                  {maxAttempts > 0 && <span className="text-gray-400">/ {maxAttempts}</span>}
                </span>
                {bestScore != null && (
                  <span className="flex items-center gap-1 text-green-700 font-semibold">
                    🏆 Điểm cao nhất: <strong>{(bestScore as number).toFixed(2)}</strong>
                  </span>
                )}
              </div>
              {lastSub?.submittedAt && (
                <div className="text-gray-400">
                  Lần gần nhất: {new Date(lastSub.submittedAt).toLocaleString('vi-VN', {
                    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-1.5 flex-shrink-0">
          {canRetry ? (
            <button
              onClick={onJoin}
              disabled={disabled}
              className="px-4 py-2 rounded-xl font-bold text-white text-sm transition transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed disabled:transform-none"
              style={{
                background: mode === 'attempted'
                  ? 'linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%)'
                  : 'linear-gradient(135deg, #14b8a6 0%, #0d9488 100%)'
              }}
            >
              {mode === 'attempted' ? '🔄 Thi lại →' : 'Vào thi →'}
            </button>
          ) : (
            <span className="px-4 py-2 rounded-xl text-sm font-semibold bg-gray-100 text-gray-500 text-center">
              Hết lượt
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

// ── Google SVG icon ──
const GoogleIcon: React.FC = () => (
  <svg className="w-6 h-6" viewBox="0 0 24 24">
    <path fill="currentColor" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
    <path fill="currentColor" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
    <path fill="currentColor" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
    <path fill="currentColor" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
  </svg>
);

export default StudentPortal;
