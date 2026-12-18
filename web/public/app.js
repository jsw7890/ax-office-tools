async function api(path, options = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "요청 실패");
  return data;
}

async function me() {
  try {
    return await api("/api/auth/me");
  } catch {
    return null;
  }
}

function nav(profile) {
  const role = profile?.role;
  const links = role === "admin"
    ? [["IT helpdesk", "/helpdesk.html"], ["회의실 관리", "/admin-rooms.html"], ["IT helpdesk 현황", "/admin-tickets.html"]]
    : [["회의실", "/rooms.html"], ["내 예약", "/mine.html"], ["IT helpdesk", "/helpdesk.html"], ["규정 챗봇", "/chat.html"]];
  return `<a href="/">사내 업무 도구</a><nav>${links.map(([t, h]) => `<a href="${h}">${t}</a>`).join("")}</nav>`;
}

const STATUS_LABEL = { received: "접수", in_progress: "처리중", done: "완료" };
const statusLabel = (s) => STATUS_LABEL[s] || s;
const CATEGORY_LABEL = { pc: "PC", account: "계정", printer_network: "프린터·네트워크", etc: "기타" };
const categoryLabel = (c) => CATEGORY_LABEL[c] || c;
// 상태는 접수 → 처리중 → 완료 순서로만 바꿀 수 있습니다(서버 규칙과 같음).
const NEXT_STATUS = { received: "in_progress", in_progress: "done" };
function transitionBlockReason(current, target) {
  if (current === target) return `이미 ${statusLabel(current)} 상태입니다.`;
  if (current === "done") return "완료된 문의는 되돌릴 수 없습니다.";
  if (NEXT_STATUS[current] !== target) return "처리중을 거쳐야 완료할 수 있습니다.";
  return "";
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function header(profile) {
  const right = profile
    ? `<span>${profile.name} · ${profile.role === "admin" ? "관리자" : "직원"}</span> <button class="secondary" id="logout">로그아웃</button>`
    : `<a href="/login.html">로그인</a>`;
  return `<div class="demo-badge" role="note">연습용 가상 데이터 · 포트폴리오 데모입니다. 실제 업무·개인정보를 입력하지 마세요.</div><header class="wrap">${nav(profile)}<div>${right}</div></header>`;
}

document.addEventListener("click", async (e) => {
  if (e.target.id === "logout") {
    await api("/api/auth/logout", { method: "POST" });
    location.href = "/login.html";
  }
});

window.ax = { api, me, header, statusLabel, categoryLabel, transitionBlockReason, esc };
