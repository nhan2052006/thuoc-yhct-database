/* ==========================================================================
   BẢN THẢO PHÒNG — DƯỢC LIỆU YHCT (GitHub Two-Way Sync + Gemini AI Grading)
   ========================================================================== */

const ATTRIBUTES = [
  { key: "ten_vi_thuoc", label: "Tên vị thuốc", defaultChecked: true },
  { key: "ten_khoa_hoc", label: "Tên khoa học (Latin)", defaultChecked: false },
  { key: "nhom_tac_dung", label: "Nhóm tác dụng", defaultChecked: false },
  { key: "phan_nhom_nho", label: "Phân nhóm nhỏ", defaultChecked: false },
  { key: "tu_khi", label: "Tứ khí", defaultChecked: true },
  { key: "ngu_vi", label: "Ngũ vị", defaultChecked: true },
  { key: "quy_kinh", label: "Quy kinh", defaultChecked: true },
  { key: "bo_phan_dung", label: "Bộ phận dùng", defaultChecked: false },
  { key: "cong_nang", label: "Công năng", defaultChecked: false },
  { key: "chu_tri", label: "Chủ trị", defaultChecked: false },
  { key: "ten_khac", label: "Tên khác", defaultChecked: false },
  { key: "ten_han_pinyin", label: "Tên Hán / Pinyin", defaultChecked: false }
];

const STORAGE_KEYS = {
  CONFIG: "yhct_config_v1",
  HERBS: "yhct_herbs_v1",
  PROGRESS: "yhct_progress_v1"
};

const state = {
  config: {
    userId: "nhan",
    owner: "",
    repo: "",
    branch: "main",
    dataPath: "duoc_lieu.json",
    ghToken: "",
    geminiKey: "",
    geminiModel: "gemini-flash-latest"
  },
  herbs: [],
  progress: {
    updatedAt: null,
    stats: {},       // { [herbId]: { attempts: 0, correct: 0, lastScore: 0, weak: false } }
    selectedIds: [], // Danh sách ID vị thuốc được tick chọn để ôn tập
    history: []      // Nhật ký các phiên làm bài
  },
  session: {
    active: false,
    id: null,
    mode: "theory",
    clueField: "ten_vi_thuoc",
    selectedAttrs: [],
    queue: [],
    currentIndex: 0,
    results: [],
    startedAt: null
  },
  groupList: {
    mode: "list",
    filterImage: false,
    groupValue: "",
    selectedGroups: [],
    groupQueue: [],
    groupIndex: 0,
    groupResults: [],
    records: [],
    lastResult: null,
    finished: false
  },
  pendingImageBlob: null,
  pendingImageExt: "webp",
  imageMarkedForRemoval: false,
  previousImagePath: ""
};

/* -------------------- UTILITIES -------------------- */
function showToast(msg, type = "info") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function setSyncStatus(mode, text) {
  const dot = document.getElementById("sync-dot");
  const label = document.getElementById("sync-label");
  dot.className = `dot ${mode}`;
  label.textContent = text;
}

function slugify(text) {
  if (!text) return "item";
  return text
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUtf8(b64) {
  const clean = b64.replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function hasGitHubConfig() {
  const c = state.config;
  return Boolean(c.owner && c.repo && c.ghToken);
}

function getProgressPath() {
  const safeId = slugify(state.config.userId || "default");
  return `progress_${safeId}.json`;
}

function resolveImageUrl(path) {
  if (!path) return "";
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("data:")) {
    return path;
  }
  return path;
}

const preloadedImageCache = new Set();

function preloadUpcomingImages(count = 3) {
  if (state.session.mode !== "image") return;
  const { queue, currentIndex } = state.session;
  for (let offset = 1; offset <= count; offset++) {
    const nextHerb = queue[currentIndex + offset];
    if (!nextHerb || !nextHerb.image) continue;
    const url = resolveImageUrl(nextHerb.image);
    if (!url || preloadedImageCache.has(url)) continue;
    preloadedImageCache.add(url);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
  }
}

function formatDateTime(isoStr) {
  if (!isoStr) return "—";
  try {
    const d = new Date(isoStr);
    return d.toLocaleString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    });
  } catch (_) {
    return isoStr;
  }
}

/* -------------------- GITHUB REST API (TWO-WAY SYNC) -------------------- */
async function githubGetFile(path) {
  const { owner, repo, branch, ghToken } = state.config;
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path}?ref=${encodeURIComponent(branch || "main")}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json"
    },
    cache: "no-store"
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub GET lỗi (${res.status}): ${errText}`);
  }
  return res.json();
}

async function githubPutFile(path, base64Content, message) {
  const { owner, repo, branch, ghToken } = state.config;
  const existing = await githubGetFile(path);
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path}`;
  const payload = {
    message,
    content: base64Content,
    branch: branch || "main"
  };
  if (existing && existing.sha) {
    payload.sha = existing.sha;
  }
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`GitHub PUT lỗi (${res.status}): ${errText}`);
  }
  return res.json();
}

async function githubDeleteFile(path, message) {
  if (!path || path.startsWith("http") || path.startsWith("data:")) return;
  const { owner, repo, branch, ghToken } = state.config;
  const existing = await githubGetFile(path);
  if (!existing || !existing.sha) return;

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message,
      sha: existing.sha,
      branch: branch || "main"
    })
  });
  if (!res.ok) {
    console.warn("Không thể xóa file ảnh cũ trên GitHub:", res.status);
  }
}

async function syncHerbsToGitHub(commitMsg = "Cập nhật dữ liệu dược liệu từ web app") {
  localStorage.setItem(STORAGE_KEYS.HERBS, JSON.stringify(state.herbs));
  if (!hasGitHubConfig()) return;

  setSyncStatus("syncing", "Đang ghi đè nguồn...");
  try {
    const jsonStr = JSON.stringify(state.herbs, null, 2);
    await githubPutFile(state.config.dataPath || "duoc_lieu.json", utf8ToBase64(jsonStr), commitMsg);
    setSyncStatus("online", `Đã đồng bộ (${state.config.userId})`);
  } catch (err) {
    console.error(err);
    setSyncStatus("offline", "Lỗi ghi GitHub");
    showToast("Lỗi khi ghi đè dữ liệu lên GitHub: " + err.message, "error");
  }
}

function saveProgressLocal() {
  state.progress.updatedAt = new Date().toISOString();
  localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(state.progress));
}

async function syncProgressToGitHub() {
  saveProgressLocal();
  if (!hasGitHubConfig()) return;

  setSyncStatus("syncing", "Đang lưu tiến độ...");
  try {
    const jsonStr = JSON.stringify(state.progress, null, 2);
    await githubPutFile(getProgressPath(), utf8ToBase64(jsonStr), `Cập nhật tiến độ học tập (${state.config.userId})`);
    setSyncStatus("online", `Đã đồng bộ (${state.config.userId})`);
  } catch (err) {
    console.error(err);
    setSyncStatus("offline", "Lỗi đồng bộ tiến độ");
  }
}

async function pullAllFromGitHub(notify = true) {
  if (!hasGitHubConfig()) {
    if (state.herbs.length === 0) {
      try {
        const res = await fetch("duoc_lieu.json", { cache: "no-store" });
        if (res.ok) {
          state.herbs = await res.json();
          localStorage.setItem(STORAGE_KEYS.HERBS, JSON.stringify(state.herbs));
        }
      } catch (_) {}
    }
    setSyncStatus("offline", "Chế độ cục bộ");
    return;
  }

  setSyncStatus("syncing", "Đang tải từ GitHub...");
  try {
    const dataFile = await githubGetFile(state.config.dataPath || "duoc_lieu.json");
    if (dataFile && dataFile.content) {
      state.herbs = JSON.parse(base64ToUtf8(dataFile.content));
      localStorage.setItem(STORAGE_KEYS.HERBS, JSON.stringify(state.herbs));
    }

    const progFile = await githubGetFile(getProgressPath());
    if (progFile && progFile.content) {
      const loaded = JSON.parse(base64ToUtf8(progFile.content));
      state.progress = {
        updatedAt: loaded.updatedAt || null,
        stats: loaded.stats || {},
        selectedIds: Array.isArray(loaded.selectedIds) ? loaded.selectedIds : [],
        history: Array.isArray(loaded.history) ? loaded.history : []
      };
      localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(state.progress));
    }

    setSyncStatus("online", `Đã kết nối (${state.config.userId})`);
    if (notify) showToast("Đã kéo dữ liệu & tiến độ mới nhất từ GitHub!", "success");
  } catch (err) {
    console.error(err);
    setSyncStatus("offline", "Lỗi kết nối GitHub");
    if (notify) showToast("Không thể tải dữ liệu từ GitHub: " + err.message, "error");
  }
}

/* -------------------- IMAGE COMPRESSION -------------------- */
function compressImageToBase64(file, maxWidth = 800, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL("image/webp", quality);
        const base64 = dataUrl.split(",")[1];
        resolve({ base64, dataUrl, ext: "webp" });
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/* -------------------- AI GRADING (GEMINI API + FALLBACK) -------------------- */
function localSemanticFallback(expected, actual) {
  const aliasMap = new Map([
    ["am", "on"],
    ["on am", "on"],
    ["lanh", "han"],
    ["han lanh", "han"],
    ["mat", "luong"],
    ["mat luong", "luong"],
    ["nong", "nhiet"],
    ["nong nhiet", "nhiet"],
    ["cay tan", "cay"],
    ["tan", "cay"],
    ["ngot cam", "ngot"],
    ["cam", "ngot"],
    ["chua toan", "chua"],
    ["toan", "chua"],
    ["dang kho", "dang"],
    ["kho", "dang"],
    ["man ham", "man"],
    ["ham", "man"],
    ["nhat dam", "nhat"],
    ["dam", "nhat"],
    ["sap", "chat"]
  ]);

  const stripDiacritics = (s) =>
    (s || "")
      .replace(/Đ/g, "D")
      .replace(/đ/g, "d")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

  const normToken = (s) => {
    let clean = stripDiacritics(s)
      .replace(/\([^)]*\)/g, " ")
      .replace(/^(ten thuoc|vi thuoc|quy kinh|tu khi|ngu vi|cong nang|chu tri)\s*:\s*/i, "")
      .replace(/[•\-–—/]+/g, " ")
      .replace(/[^a-z0-9,\s]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return aliasMap.get(clean) || clean;
  };

  const splitMeanings = (raw) => {
    const baseParts = (raw || "")
      .split(/[,;\n]+/)
      .map((p) => p.trim())
      .filter(Boolean);

    const expanded = [];
    for (const part of baseParts) {
      const cleaned = normToken(part);
      if (!cleaned) continue;
      expanded.push(cleaned);

      // Nếu người dùng gõ liền nhiều khí/vị như "cay ngot" hoặc "on mat"
      const words = cleaned.split(" ").filter(Boolean);
      if (words.length > 1) {
        const mappedWords = words.map((w) => aliasMap.get(w) || w);
        if (mappedWords.length > 1 && mappedWords.every((w) => w.length >= 2)) {
          expanded.push(...mappedWords);
        }
      }
    }
    return [...new Set(expanded)];
  };

  const expNorm = normToken(expected);
  const actNorm = normToken(actual);

  if (!expNorm && !actNorm) return { score: 1, status: "correct", feedback: "Không có dữ liệu yêu cầu." };
  if (!actNorm) return { score: 0, status: "wrong", feedback: "Chưa nhập câu trả lời." };
  if (expNorm === actNorm) return { score: 1, status: "correct", feedback: "Chính xác hoàn toàn." };

  const expParts = (expected || "")
    .split(/[,;\n]+/)
    .map((p) => normToken(p))
    .filter(Boolean);
  const actTokens = splitMeanings(actual);

  if (expParts.length > 1) {
    let matched = 0;
    for (const ep of expParts) {
      if (actTokens.some((at) => at === ep || ep.includes(at) || at.includes(ep))) {
        matched++;
      }
    }
    const ratio = matched / expParts.length;
    if (ratio >= 0.99) return { score: 1, status: "correct", feedback: "Đủ các ý chính (chấp nhận đảo thứ tự hoặc gõ liền)." };
    if (ratio > 0) {
      return {
        score: Number(ratio.toFixed(2)),
        status: "partial",
        feedback: `Đúng ${matched}/${expParts.length} ý chính. Kiểm tra lại phần còn thiếu.`
      };
    }
  }

  if (expNorm.includes(actNorm) && actNorm.length >= 2) {
    return { score: 0.9, status: "correct", feedback: "Khớp nội dung cốt lõi (bỏ qua chú thích/từ phụ)." };
  }

  return { score: 0, status: "wrong", feedback: "Chưa khớp với đáp án chuẩn." };
}

async function gradeWithAI(herb, userAnswers) {
  const items = Object.entries(userAnswers).map(([key, userVal]) => {
    const meta = ATTRIBUTES.find((a) => a.key === key);
    return {
      key,
      label: meta ? meta.label : key,
      expected: herb[key] || "",
      userAnswer: userVal || ""
    };
  });

  if (!state.config.geminiKey) {
    const results = items.map((item) => ({
      ...item,
      ...localSemanticFallback(item.expected, item.userAnswer)
    }));
    const avg = results.reduce((s, r) => s + r.score, 0) / (results.length || 1);
    return { overallScore: Number(avg.toFixed(2)), items: results, usedAI: false };
  }

  const prompt = `Bạn là giảng viên Y học Cổ truyền đang chấm bài kiểm tra dược liệu cho sinh viên y khoa.
Hãy đánh giá độ tương đồng ngữ nghĩa giữa ĐÁP ÁN CHUẨN và CÂU TRẢ LỜI CỦA SINH VIÊN cho vị thuốc "${herb.ten_vi_thuoc}".

Quy tắc chấm điểm:
1. Bỏ qua các tiền tố dẫn nhập (ví dụ "Tên thuốc: ABC" và "ABC" được chấm 1.0 điểm).
2. Chấp nhận đảo thứ tự (ví dụ Quy kinh "Phế, Tỳ" và "Tỳ, Phế" được chấm 1.0 điểm) hoặc dùng thuật ngữ tương đương trong YHCT (ví dụ "Ấm" và "Ôn (ấm)", "Cay" và "Cay (Tân)", "Tả hỏa" và "Giáng hỏa").
3. Nếu đáp án có nhiều ý (ví dụ Công năng hoặc nhiều Quy kinh) mà sinh viên trả lời đúng một phần, chấm điểm thành phần từ 0.1 đến 0.9 và chỉ rõ ý còn thiếu.
4. Trả về DUY NHẤT một JSON hợp lệ theo định dạng sau (không kèm markdown):
{
  "results": [
    {
      "key": "tên_trường",
      "score": 0.0,
      "status": "correct | partial | wrong",
      "feedback": "Nhận xét ngắn gọn 1 câu bằng tiếng Việt"
    }
  ]
}

Danh sách cần chấm:
${JSON.stringify(items, null, 2)}`;

  try {
    const preferred = (state.config.geminiModel || "gemini-flash-latest").trim();
    const candidates = [
      ...new Set([
        preferred,
        "gemini-flash-latest",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-4-argon"
      ])
    ];

    let parsed = null;
    let lastErr = null;

    for (const model of candidates) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(state.config.geminiKey)}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json"
            }
          })
        });

        if (!res.ok) {
          lastErr = new Error(`Model ${model} HTTP ${res.status}`);
          continue;
        }
        const data = await res.json();
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        parsed = JSON.parse(rawText);
        break;
      } catch (e) {
        lastErr = e;
      }
    }

    if (!parsed) throw lastErr || new Error("Không gọi được Gemini API");

    const merged = items.map((item) => {
      const found = (parsed.results || []).find((r) => r.key === item.key);
      if (!found) return { ...item, ...localSemanticFallback(item.expected, item.userAnswer) };
      return {
        ...item,
        score: Number(found.score ?? 0),
        status: found.status || (found.score >= 0.85 ? "correct" : found.score > 0 ? "partial" : "wrong"),
        feedback: found.feedback || ""
      };
    });

    const avg = merged.reduce((s, r) => s + r.score, 0) / (merged.length || 1);
    return { overallScore: Number(avg.toFixed(2)), items: merged, usedAI: true };
  } catch (err) {
    console.warn("Gemini API fallback:", err);
    showToast("Gemini API tạm gián đoạn, chuyển sang chấm so khớp nội bộ.", "info");
    const results = items.map((item) => ({
      ...item,
      ...localSemanticFallback(item.expected, item.userAnswer)
    }));
    const avg = results.reduce((s, r) => s + r.score, 0) / (results.length || 1);
    return { overallScore: Number(avg.toFixed(2)), items: results, usedAI: false };
  }
}

/* -------------------- UI RENDERING & EVENTS -------------------- */
function populateGroupSelects() {
  const groups = [...new Set(state.herbs.map((h) => h.nhom_tac_dung).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "vi")
  );
  const selStudy = document.getElementById("filter-group");
  const selDb = document.getElementById("db-filter-group");
  const selPickGroup = document.getElementById("sel-filter-group");

  selStudy.innerHTML = `<option value="ALL">Tất cả nhóm tác dụng (${state.herbs.length} vị)</option>`;
  selDb.innerHTML = `<option value="ALL">Tất cả nhóm tác dụng</option>`;
  selPickGroup.innerHTML = `<option value="ALL">Tất cả phân nhóm lớn (${state.herbs.length} vị)</option>`;

  groups.forEach((g) => {
    const count = state.herbs.filter((h) => h.nhom_tac_dung === g).length;
    selStudy.insertAdjacentHTML("beforeend", `<option value="${g}">${g} (${count})</option>`);
    selDb.insertAdjacentHTML("beforeend", `<option value="${g}">${g} (${count})</option>`);
    selPickGroup.insertAdjacentHTML("beforeend", `<option value="${g}">${g} (${count})</option>`);
  });

  populateSubgroupSelect();
  populateGroupListSelect();
  document.getElementById("badge-count").textContent = state.herbs.length;
  updateSelectedBadges();
}

function populateSubgroupSelect() {
  const selectedGroup = document.getElementById("sel-filter-group").value;
  const selSub = document.getElementById("sel-filter-subgroup");
  const baseList =
    selectedGroup === "ALL"
      ? state.herbs
      : state.herbs.filter((h) => h.nhom_tac_dung === selectedGroup);

  const subgroups = [...new Set(baseList.map((h) => h.phan_nhom_nho).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "vi")
  );

  const prevVal = selSub.value;
  selSub.innerHTML = `<option value="ALL">Tất cả phân nhóm nhỏ</option>`;
  subgroups.forEach((sg) => {
    const count = baseList.filter((h) => h.phan_nhom_nho === sg).length;
    selSub.insertAdjacentHTML("beforeend", `<option value="${sg}">${sg} (${count})</option>`);
  });
  if (subgroups.includes(prevVal)) {
    selSub.value = prevVal;
  }
}

function updateSelectedBadges() {
  const validIds = new Set(state.herbs.map((h) => h.id));
  state.progress.selectedIds = (state.progress.selectedIds || []).filter((id) => validIds.has(id));
  const count = state.progress.selectedIds.length;
  document.getElementById("badge-selected").textContent = count;
  document.getElementById("sel-btn-count").textContent = count;
}

function updateStatsUI() {
  const stats = Object.values(state.progress.stats || {});
  const mastered = stats.filter((s) => s.correct > 0 && !s.weak).length;
  const weak = stats.filter((s) => s.weak).length;
  const attempts = stats.reduce((sum, s) => sum + (s.attempts || 0), 0);

  document.getElementById("stat-mastered").textContent = mastered;
  document.getElementById("stat-weak").textContent = weak;
  document.getElementById("stat-attempts").textContent = attempts;
}

function renderAttributeChips() {
  const container = document.getElementById("attr-checkboxes");
  container.innerHTML = "";
  ATTRIBUTES.forEach((attr) => {
    const label = document.createElement("label");
    label.className = `attr-chip ${attr.defaultChecked ? "selected" : ""}`;
    label.innerHTML = `<input type="checkbox" value="${attr.key}" ${attr.defaultChecked ? "checked" : ""} /> <span>${attr.label}</span>`;
    const cb = label.querySelector("input");
    cb.addEventListener("change", () => {
      label.classList.toggle("selected", cb.checked);
    });
    container.appendChild(label);
  });
}

function getSelectedAttributes() {
  return [...document.querySelectorAll("#attr-checkboxes input:checked")].map((el) => el.value);
}

function switchTab(tabName) {
  document.querySelectorAll(".nav-tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tabName));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
  if (tabName === "database") renderDatabaseTable();
  if (tabName === "select") renderSelectionTable();
  if (tabName === "group-list") populateGroupListSelect();
  if (tabName === "history") renderHistoryTab();
}

/* -------------------- TAB: CHỌN THUỐC ÔN TẬP -------------------- */
function getFilteredSortedSelectionHerbs() {
  const query = document.getElementById("sel-search").value.trim().toLowerCase();
  const group = document.getElementById("sel-filter-group").value;
  const subgroup = document.getElementById("sel-filter-subgroup").value;
  const sortBy = document.getElementById("sel-sort").value;
  const selectedSet = new Set(state.progress.selectedIds || []);

  let list = state.herbs.filter((h) => {
    if (group !== "ALL" && h.nhom_tac_dung !== group) return false;
    if (subgroup !== "ALL" && h.phan_nhom_nho !== subgroup) return false;
    if (query) {
      const hay = [
        h.ten_vi_thuoc,
        h.ten_khoa_hoc,
        h.nhom_tac_dung,
        h.phan_nhom_nho,
        h.cong_nang,
        h.ten_khac
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  list.sort((a, b) => {
    if (sortBy === "selected_first") {
      const sa = selectedSet.has(a.id) ? 0 : 1;
      const sb = selectedSet.has(b.id) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return (a.ten_vi_thuoc || "").localeCompare(b.ten_vi_thuoc || "", "vi");
    }
    if (sortBy === "group_asc") {
      const gCmp = (a.nhom_tac_dung || "").localeCompare(b.nhom_tac_dung || "", "vi");
      if (gCmp !== 0) return gCmp;
      const sgCmp = (a.phan_nhom_nho || "").localeCompare(b.phan_nhom_nho || "", "vi");
      if (sgCmp !== 0) return sgCmp;
      return (a.ten_vi_thuoc || "").localeCompare(b.ten_vi_thuoc || "", "vi");
    }
    if (sortBy === "subgroup_asc") {
      const sgCmp = (a.phan_nhom_nho || "").localeCompare(b.phan_nhom_nho || "", "vi");
      if (sgCmp !== 0) return sgCmp;
      return (a.ten_vi_thuoc || "").localeCompare(b.ten_vi_thuoc || "", "vi");
    }
    if (sortBy === "name_asc") {
      return (a.ten_vi_thuoc || "").localeCompare(b.ten_vi_thuoc || "", "vi");
    }
    return (a.stt || 0) - (b.stt || 0);
  });

  return list;
}

function renderSelectionTable() {
  const list = getFilteredSortedSelectionHerbs();
  const selectedSet = new Set(state.progress.selectedIds || []);

  document.getElementById("sel-filter-meta").textContent =
    `Đang hiển thị ${list.length} vị thuốc • Đã chọn tổng cộng ${selectedSet.size} vị`;

  const masterCb = document.getElementById("sel-master-checkbox");
  masterCb.checked = list.length > 0 && list.every((h) => selectedSet.has(h.id));

  const tbody = document.getElementById("sel-tbody");
  tbody.innerHTML = "";

  list.forEach((h) => {
    const isChecked = selectedSet.has(h.id);
    const st = state.progress.stats[h.id];
    let statusBadge = `<span class="tag neutral">Chưa ôn</span>`;
    if (st) {
      statusBadge = st.weak
        ? `<span class="tag">Cần ôn lại</span>`
        : `<span class="tag ok">Đã đạt (${st.correct}/${st.attempts})</span>`;
    }

    const tr = document.createElement("tr");
    if (isChecked) tr.className = "row-selected";
    tr.innerHTML = `
      <td style="text-align: center;">
        <input type="checkbox" class="sel-row-cb" data-id="${h.id}" ${isChecked ? "checked" : ""} />
      </td>
      <td>${h.stt || "—"}</td>
      <td>
        <strong>${h.ten_vi_thuoc}</strong>
        <div class="latin-name">${h.ten_khoa_hoc || ""}</div>
      </td>
      <td>${h.nhom_tac_dung || "—"}</td>
      <td>${h.phan_nhom_nho || "—"}</td>
      <td>
        <div><strong>Khí:</strong> ${h.tu_khi || "—"} &bull; <strong>Vị:</strong> ${h.ngu_vi || "—"}</div>
        <div><strong>Quy kinh:</strong> ${h.quy_kinh || "—"}</div>
      </td>
      <td>${statusBadge}</td>
    `;

    const cb = tr.querySelector(".sel-row-cb");
    cb.addEventListener("change", () => {
      toggleHerbSelection(h.id, cb.checked);
      tr.classList.toggle("row-selected", cb.checked);
    });
    tbody.appendChild(tr);
  });
}

let selectionSyncTimer = null;
function scheduleSelectionSync() {
  updateSelectedBadges();
  localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(state.progress));
  clearTimeout(selectionSyncTimer);
  selectionSyncTimer = setTimeout(() => {
    syncProgressToGitHub();
  }, 1200);
}

function toggleHerbSelection(herbId, checked) {
  const set = new Set(state.progress.selectedIds || []);
  if (checked) set.add(herbId);
  else set.delete(herbId);
  state.progress.selectedIds = [...set];
  scheduleSelectionSync();
}

/* -------------------- TAB: LIỆT KÊ THUỐC THEO NHÓM / THỰC HÀNH ẢNH -------------------- */
function stripParensVariants(raw) {
  if (!raw) return [];
  const text = String(raw).trim();
  if (!text) return [];
  const variants = [text];
  const withoutParens = text.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (withoutParens) variants.push(withoutParens);
  const innerMatches = text.matchAll(/\(([^)]*)\)/g);
  for (const m of innerMatches) {
    const inner = (m[1] || "").trim();
    if (inner) variants.push(inner);
  }
  return [...new Set(variants)];
}

function normalizeHerbName(text) {
  if (!text) return "";
  return String(text)
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitGroupListTokens(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,;/\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getAcceptedHerbVariants(herb) {
  const rawSources = [herb.ten_vi_thuoc || ""];
  if (herb.ten_khac) {
    splitGroupListTokens(herb.ten_khac).forEach((alias) => rawSources.push(alias));
  }
  const normSet = new Set();
  for (const src of rawSources) {
    for (const v of stripParensVariants(src)) {
      const nv = normalizeHerbName(v);
      if (nv) normSet.add(nv);
    }
  }
  return normSet;
}

function getGroupListBuckets(filterImage = false) {
  // Gom theo từng phan_nhom_nho, giữ nguyên mọi bản ghi (không khử trùng theo ten_vi_thuoc hay id)
  const map = new Map();
  state.herbs.forEach((h) => {
    const key = String(h.phan_nhom_nho || "").trim();
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    if (!filterImage || Boolean((h.image || "").trim())) {
      map.get(key).push(h);
    }
  });

  return map;
}

function getGroupListTargetRecords(groupValues, filterImage) {
  const buckets = getGroupListBuckets(filterImage);
  const groups = Array.isArray(groupValues)
    ? groupValues
    : groupValues
    ? [groupValues]
    : [];
  // Hợp toàn bộ bản ghi thuộc các phân nhóm đã chọn, giữ nguyên theo id (không khử trùng)
  const combined = [];
  groups.forEach((g) => {
    const list = buckets.get(g) || [];
    list.forEach((rec) => combined.push(rec));
  });
  return combined;
}

function updateGroupListMultiSummary() {
  const el = document.getElementById("gl-multi-summary");
  if (!el) return;
  const count = (state.groupList.selectedGroups || []).length;
  if (count > 0) {
    el.textContent = `Đang chọn ${count} phân nhóm nhỏ`;
    el.classList.remove("hidden");
  } else {
    el.textContent = "";
    el.classList.add("hidden");
  }
}

function openGroupListMultiModal() {
  const modal = document.getElementById("gl-multi-modal");
  if (!modal) return;
  document.getElementById("gl-multi-search").value = "";
  renderGroupListMultiList();
  modal.classList.remove("hidden");
}

function renderGroupListMultiList(tempSelectedSet = null) {
  const listEl = document.getElementById("gl-multi-list");
  if (!listEl) return;
  const query = (document.getElementById("gl-multi-search")?.value || "").trim().toLowerCase();
  const filterImage = Boolean(state.groupList.filterImage);
  const buckets = getGroupListBuckets(filterImage);
  const keys = [...buckets.keys()].sort((a, b) => a.localeCompare(b, "vi"));

  let selectedSet = tempSelectedSet;
  if (!selectedSet) {
    selectedSet = new Set(
      listEl.dataset.initialized === "1"
        ? [...listEl.querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.value)
        : state.groupList.selectedGroups || []
    );
  }

  const updateCount = () => {
    const countEl = document.getElementById("gl-multi-count");
    if (countEl) countEl.textContent = `Đã chọn ${selectedSet.size} phân nhóm nhỏ`;
  };

  listEl.innerHTML = "";
  listEl.dataset.initialized = "1";
  listEl._selectedSet = selectedSet;

  keys.forEach((k) => {
    if (query && !k.toLowerCase().includes(query)) return;
    const count = (buckets.get(k) || []).length;
    const isChecked = selectedSet.has(k);
    const label = document.createElement("label");
    label.className = `attr-chip ${isChecked ? "selected" : ""}`;
    label.innerHTML = `<input type="checkbox" value="${k.replace(/"/g, "&quot;")}" ${isChecked ? "checked" : ""} /> <span>${k} (${count})</span>`;
    const cb = label.querySelector("input");
    cb.addEventListener("change", () => {
      if (cb.checked) selectedSet.add(k);
      else selectedSet.delete(k);
      label.classList.toggle("selected", cb.checked);
      updateCount();
    });
    listEl.appendChild(label);
  });

  updateCount();
}

function syncGroupListFilterCheckboxes(checked) {
  state.groupList.filterImage = Boolean(checked);
  const setupCb = document.getElementById("gl-filter-image");
  const arenaCb = document.getElementById("gl-arena-filter-image");
  if (setupCb) {
    setupCb.checked = state.groupList.filterImage;
    setupCb.closest(".attr-chip")?.classList.toggle("selected", state.groupList.filterImage);
  }
  if (arenaCb) {
    arenaCb.checked = state.groupList.filterImage;
    arenaCb.closest(".attr-chip")?.classList.toggle("selected", state.groupList.filterImage);
  }
}

function populateGroupListSelect() {
  const filterCb = document.getElementById("gl-filter-image");
  const selEl = document.getElementById("gl-group-value");
  if (!selEl) return;

  const filterImage = filterCb ? filterCb.checked : Boolean(state.groupList.filterImage);
  syncGroupListFilterCheckboxes(filterImage);

  const buckets = getGroupListBuckets(filterImage);
  const prevVal = selEl.value;

  const keys = [...buckets.keys()].sort((a, b) => a.localeCompare(b, "vi"));
  selEl.innerHTML = `<option value="__RANDOM__">🎲 Ngẫu nhiên (Random) — ${keys.length} phân nhóm</option>`;
  keys.forEach((k) => {
    const count = buckets.get(k).length;
    selEl.insertAdjacentHTML("beforeend", `<option value="${k.replace(/"/g, "&quot;")}">${k} (${count} vị)</option>`);
  });

  if (prevVal === "__RANDOM__" || keys.includes(prevVal)) {
    selEl.value = prevVal;
  }
  updateGroupListMultiSummary();
}

function startGroupListSession(forceRandom = false, customGroups = null) {
  const modeRadio = document.querySelector('input[name="gl-mode"]:checked');
  const mode = modeRadio ? modeRadio.value : "list";
  const filterCb = document.getElementById("gl-filter-image");
  const filterImage = filterCb ? filterCb.checked : false;
  const selectedVal = document.getElementById("gl-group-value").value || "__RANDOM__";

  const buckets = getGroupListBuckets(filterImage);
  const keys = [...buckets.keys()];

  if (keys.length === 0) {
    showToast("Không tìm thấy phân nhóm nhỏ nào trong dữ liệu.", "error");
    return;
  }

  let activeGroups = [];
  if (Array.isArray(customGroups) && customGroups.length > 0) {
    activeGroups = [...customGroups];
  } else if (!forceRandom && Array.isArray(state.groupList.selectedGroups) && state.groupList.selectedGroups.length > 0) {
    activeGroups = [...state.groupList.selectedGroups];
  } else {
    let targetKey = selectedVal;
    if (forceRandom || targetKey === "__RANDOM__" || !buckets.has(targetKey)) {
      const candidates = forceRandom && keys.length > 1
        ? keys.filter((k) => k !== state.groupList.groupValue)
        : keys;
      targetKey = candidates[Math.floor(Math.random() * candidates.length)];
    }
    activeGroups = [targetKey];
    state.groupList.selectedGroups = [];
  }

  // Khởi tạo hàng đợi kiểm tra từng phân nhóm nhỏ một (giữ nguyên mọi bản ghi, không khử trùng)
  const groupQueue = [...activeGroups];
  const currentGroup = groupQueue[0];
  const records = getGroupListTargetRecords(currentGroup, filterImage);

  state.groupList = {
    mode,
    filterImage,
    groupValue: currentGroup,
    selectedGroups: groupQueue.length > 1 || (Array.isArray(customGroups) && customGroups.length > 0) ? [...groupQueue] : [],
    groupQueue,
    groupIndex: 0,
    groupResults: [],
    records,
    lastResult: null,
    finished: false
  };

  updateGroupListMultiSummary();
  renderGroupListArena(true);
}

function recordCurrentGroupResult(res) {
  if (!res) return;
  const idx = state.groupList.groupIndex || 0;
  const groupName = (state.groupList.groupQueue || [])[idx] || state.groupList.groupValue;
  state.groupList.groupResults[idx] = {
    groupValue: groupName,
    filterImage: Boolean(state.groupList.filterImage),
    passed: res.correct.length,
    total: res.total,
    pct: res.pct,
    missingIds: res.missing.map((r) => r.id),
    missingNames: res.missing.map((r) => r.ten_vi_thuoc),
    extraInputs: [...res.wrongOrExtra]
  };
}

function nextGroupInQueue() {
  if (state.groupList.lastResult) {
    recordCurrentGroupResult(state.groupList.lastResult);
  }
  const queue = state.groupList.groupQueue || [];
  if (state.groupList.groupIndex + 1 < queue.length) {
    state.groupList.groupIndex += 1;
    const nextGroup = queue[state.groupList.groupIndex];
    state.groupList.groupValue = nextGroup;
    state.groupList.records = getGroupListTargetRecords(nextGroup, state.groupList.filterImage);
    state.groupList.lastResult = null;
    state.groupList.finished = false;
    renderGroupListArena(true);
  } else {
    finishGroupListSession();
  }
}

function renderGroupListArena(resetInput = false) {
  const { mode, filterImage, groupValue, records, finished } = state.groupList;
  document.getElementById("gl-setup").classList.add("hidden");
  document.getElementById("gl-arena").classList.remove("hidden");

  syncGroupListFilterCheckboxes(filterImage);

  const totalGroups = Math.max(1, (state.groupList.groupQueue || []).length);
  const currentNum = Math.min((state.groupList.groupIndex || 0) + 1, totalGroups);
  const progressEl = document.getElementById("gl-queue-progress");
  if (progressEl) {
    progressEl.textContent = `Nhóm ${currentNum} / ${totalGroups}`;
  }

  const scopeLabel = filterImage ? "Đang bật Lọc ảnh (chỉ bản ghi có ảnh)" : "Tất cả bản ghi trong phân nhóm";
  document.getElementById("gl-target-type").textContent = `Phân nhóm nhỏ • ${scopeLabel}`;
  document.getElementById("gl-target-title").textContent = groupValue;
  document.getElementById("gl-target-count").textContent = `${records.length} vị thuốc`;

  const nameCounts = new Map();
  records.forEach((h) => {
    const nk = normalizeHerbName(h.ten_vi_thuoc);
    nameCounts.set(nk, (nameCounts.get(nk) || 0) + 1);
  });
  const dupCount = [...nameCounts.values()].filter((c) => c > 1).length;
  const dupNote = document.getElementById("gl-dup-note");
  if (dupCount > 0) {
    dupNote.textContent = `Có ${dupCount} tên lặp lại trong phạm vi`;
    dupNote.classList.remove("hidden");
  } else {
    dupNote.classList.add("hidden");
  }

  const imgGrid = document.getElementById("gl-image-grid");
  imgGrid.innerHTML = "";
  if (mode === "image") {
    const imgRecords = records.filter((h) => Boolean((h.image || "").trim()));
    if (imgRecords.length > 0) {
      imgGrid.classList.remove("hidden");
      imgRecords.forEach((h, idx) => {
        const card = document.createElement("div");
        card.className = "gl-image-card";
        card.innerHTML = `
          <img src="${resolveImageUrl(h.image)}" alt="Dược liệu #${idx + 1}" loading="lazy" />
          <span class="gl-image-index">#${idx + 1}</span>
        `;
        imgGrid.appendChild(card);
      });
    } else {
      imgGrid.classList.add("hidden");
    }
  } else {
    imgGrid.classList.add("hidden");
  }

  const inputEl = document.getElementById("gl-answer-input");
  const submitBtn = document.getElementById("btn-gl-submit");
  if (resetInput) {
    inputEl.value = "";
    inputEl.disabled = false;
    submitBtn.disabled = false;
    document.getElementById("gl-result").classList.add("hidden");
    document.getElementById("gl-result").innerHTML = "";
  } else {
    inputEl.disabled = Boolean(finished);
    submitBtn.disabled = Boolean(finished);
  }
}

function splitWithoutSeparatorsLongestMatch(raw, targetRecords) {
  const words = normalizeHerbName(raw).split(" ").filter(Boolean);
  if (words.length <= 1) return [raw.trim()].filter(Boolean);

  // Tập biến thể ưu tiên từ tập mục tiêu, sau đó toàn bộ kho thuốc
  const variantSet = new Set();
  const collectFrom = (list) => {
    (list || []).forEach((h) => {
      getAcceptedHerbVariants(h).forEach((v) => {
        if (v) variantSet.add(v);
      });
    });
  };
  collectFrom(targetRecords);
  collectFrom(state.herbs);

  const variantTuples = [...variantSet]
    .map((v) => v.split(" ").filter(Boolean))
    .filter((arr) => arr.length >= 1)
    .sort((a, b) => b.length - a.length);

  const tokens = [];
  let unknownBuf = [];
  let matchedAny = false;
  let pos = 0;

  while (pos < words.length) {
    let foundLen = 0;
    for (let k = 0; k < variantTuples.length; k++) {
      const vt = variantTuples[k];
      if (pos + vt.length > words.length) continue;
      let ok = true;
      for (let j = 0; j < vt.length; j++) {
        if (words[pos + j] !== vt[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        foundLen = vt.length;
        break;
      }
    }

    if (foundLen > 0) {
      if (unknownBuf.length > 0) {
        tokens.push(unknownBuf.join(" "));
        unknownBuf = [];
      }
      tokens.push(words.slice(pos, pos + foundLen).join(" "));
      matchedAny = true;
      pos += foundLen;
    } else {
      unknownBuf.push(words[pos]);
      pos += 1;
    }
  }

  if (unknownBuf.length > 0) {
    tokens.push(unknownBuf.join(" "));
  }

  return matchedAny ? tokens : [raw.trim()].filter(Boolean);
}

function gradeGroupListAnswer(records, rawInput) {
  const hasExplicitSep = /[,;/\n]/.test(String(rawInput || ""));
  const userTokens = hasExplicitSep
    ? splitGroupListTokens(rawInput)
    : splitWithoutSeparatorsLongestMatch(rawInput, records);
  const acceptedPerRecord = records.map((h) => getAcceptedHerbVariants(h));
  const usedIndices = new Set();

  const correct = [];
  const wrongOrExtra = [];

  for (const token of userTokens) {
    const tokenNorms = stripParensVariants(token)
      .map((v) => normalizeHerbName(v))
      .filter(Boolean);

    let matchedIdx = -1;
    for (let i = 0; i < records.length; i++) {
      if (usedIndices.has(i)) continue;
      const accepted = acceptedPerRecord[i];
      if (tokenNorms.some((tn) => accepted.has(tn))) {
        matchedIdx = i;
        break;
      }
    }

    if (matchedIdx !== -1) {
      usedIndices.add(matchedIdx);
      correct.push({ record: records[matchedIdx], userInput: token });
    } else {
      wrongOrExtra.push(token);
    }
  }

  const missing = [];
  for (let i = 0; i < records.length; i++) {
    if (!usedIndices.has(i)) {
      missing.push(records[i]);
    }
  }

  const total = records.length;
  const pct = total > 0 ? Math.round((correct.length / total) * 100) : 0;
  return { correct, wrongOrExtra, missing, total, pct };
}

function finishGroupListSession() {
  if (state.groupList.finished) return;
  if (state.groupList.lastResult) {
    recordCurrentGroupResult(state.groupList.lastResult);
  }

  const savedGroupResults = (state.groupList.groupResults || []).filter(Boolean);
  if (savedGroupResults.length === 0) return;

  const totalPassed = savedGroupResults.reduce((sum, g) => sum + (g.passed || 0), 0);
  const totalCount = savedGroupResults.reduce((sum, g) => sum + (g.total || 0), 0);
  const allMissingIds = savedGroupResults.flatMap((g) => g.missingIds || []);
  const allMissingNames = savedGroupResults.flatMap((g) => g.missingNames || []);
  const allExtraInputs = savedGroupResults.flatMap((g) => g.extraInputs || []);
  const activeGroups = (state.groupList.groupQueue || []).length > 0
    ? [...state.groupList.groupQueue]
    : state.groupList.groupValue
    ? [state.groupList.groupValue]
    : [];

  if (!Array.isArray(state.progress.history)) state.progress.history = [];
  state.progress.history.push({
    id: `sess_${Date.now()}`,
    type: "group_list",
    mode: state.groupList.mode,
    groupValues: activeGroups,
    filterImage: Boolean(state.groupList.filterImage),
    passed: totalPassed,
    total: totalCount,
    groupResults: savedGroupResults,
    missingIds: allMissingIds,
    missingNames: allMissingNames,
    extraInputs: allExtraInputs,
    finishedAt: new Date().toISOString()
  });

  if (state.progress.history.length > 100) {
    state.progress.history = state.progress.history.slice(-100);
  }

  saveProgressLocal();
  if (typeof syncProgressToGitHub === "function") {
    syncProgressToGitHub();
  }

  state.groupList.finished = true;
  const inputEl = document.getElementById("gl-answer-input");
  const submitBtn = document.getElementById("btn-gl-submit");
  if (inputEl) {
    inputEl.value = "";
    inputEl.disabled = true;
  }
  if (submitBtn) submitBtn.disabled = true;

  if (state.groupList.lastResult) {
    renderGroupListResult(state.groupList.lastResult);
  }
  showToast(`Đã lưu kết quả ${savedGroupResults.length} phân nhóm vào Lịch sử làm bài!`, "success");
}

function renderGroupListResult(res) {
  state.groupList.lastResult = res;
  recordCurrentGroupResult(res);

  const panel = document.getElementById("gl-result");
  const pillClass = res.pct >= 80 ? "good" : res.pct >= 40 ? "partial" : "bad";
  const totalGroups = Math.max(1, (state.groupList.groupQueue || []).length);
  const currentIdx = state.groupList.groupIndex || 0;
  const isLastGroup = currentIdx >= totalGroups - 1;

  const correctHtml = res.correct.length > 0
    ? res.correct
        .map(({ record, userInput }) => {
          const sameNorm = normalizeHerbName(userInput) === normalizeHerbName(record.ten_vi_thuoc);
          const extra = sameNorm ? "" : ` <span class="muted">(bạn gõ: ${userInput})</span>`;
          return `<li>• <strong>${record.ten_vi_thuoc}</strong>${extra}</li>`;
        })
        .join("")
    : `<li class="muted">Chưa có vị nào đúng.</li>`;

  const wrongHtml = res.wrongOrExtra.length > 0
    ? res.wrongOrExtra.map((t) => `<li>• ${t}</li>`).join("")
    : `<li class="muted">Không có.</li>`;

  const missingHtml = res.missing.length > 0
    ? res.missing
        .map((r) => {
          const aliasNote = r.ten_khac ? ` <span class="muted">(${r.ten_khac})</span>` : "";
          return `<li>• <strong>${r.ten_vi_thuoc}</strong>${aliasNote}</li>`;
        })
        .join("")
    : `<li class="muted">Không thiếu vị nào!</li>`;

  const finishedBanner = state.groupList.finished
    ? `<span class="tag ok" style="margin-left:8px;">Đã lưu vào lịch sử</span>`
    : "";

  const primaryActionBtn = isLastGroup
    ? `<button type="button" id="btn-gl-finish" class="btn btn-primary btn-sm" ${state.groupList.finished ? "disabled" : ""}>🏁 Kết thúc &amp; Lưu lịch sử</button>`
    : `<button type="button" id="btn-gl-next-group" class="btn btn-primary btn-sm">Nhóm tiếp theo &rarr;</button>`;

  panel.innerHTML = `
    <div class="grading-header">
      <div>
        <strong>Kết quả liệt kê (${currentIdx + 1}/${totalGroups}): ${state.groupList.groupValue}</strong>${finishedBanner}
        <div class="muted" style="font-size:0.82rem;">Khớp ${res.correct.length} / ${res.total} vị trong tập mục tiêu${state.groupList.filterImage ? " (đang bật Lọc ảnh)" : ""}</div>
      </div>
      <span class="score-pill ${pillClass}">${res.pct}%</span>
    </div>
    <div class="gl-result-grid">
      <div class="gl-result-col good">
        <h4>✅ Đúng (${res.correct.length})</h4>
        <ul class="gl-result-list">${correctHtml}</ul>
      </div>
      <div class="gl-result-col missing">
        <h4>❌ Thiếu (${res.missing.length})</h4>
        <ul class="gl-result-list">${missingHtml}</ul>
      </div>
      <div class="gl-result-col warn">
        <h4>⚠️ Dư thừa (${res.wrongOrExtra.length})</h4>
        <ul class="gl-result-list">${wrongHtml}</ul>
      </div>
    </div>
    <div class="btn-row mt-16" style="flex-wrap:wrap; gap:8px;">
      ${primaryActionBtn}
      <button type="button" id="btn-gl-retry" class="btn btn-secondary btn-sm" ${state.groupList.finished ? "disabled" : ""}>🔁 Chấm lại nhóm này</button>
      <button type="button" id="btn-gl-change-group" class="btn btn-secondary btn-sm">🎲 Đổi nhóm</button>
      ${state.groupList.finished ? `<button type="button" id="btn-gl-go-history" class="btn btn-ghost btn-sm">📈 Xem Lịch sử làm bài</button>` : ""}
    </div>
  `;

  const nextBtn = panel.querySelector("#btn-gl-next-group");
  if (nextBtn) nextBtn.addEventListener("click", nextGroupInQueue);

  const finishBtn = panel.querySelector("#btn-gl-finish");
  if (finishBtn) finishBtn.addEventListener("click", finishGroupListSession);

  const retryBtn = panel.querySelector("#btn-gl-retry");
  if (retryBtn) {
    retryBtn.addEventListener("click", () => {
      state.groupList.finished = false;
      state.groupList.lastResult = null;
      const inputEl = document.getElementById("gl-answer-input");
      const submitBtn = document.getElementById("btn-gl-submit");
      if (inputEl) inputEl.disabled = false;
      if (submitBtn) submitBtn.disabled = false;
      panel.classList.add("hidden");
      panel.innerHTML = "";
    });
  }

  const changeBtn = panel.querySelector("#btn-gl-change-group");
  if (changeBtn) {
    changeBtn.addEventListener("click", () => {
      state.groupList.finished = false;
      state.groupList.lastResult = null;
      document.getElementById("gl-arena").classList.add("hidden");
      document.getElementById("gl-setup").classList.remove("hidden");
    });
  }

  const goHistBtn = panel.querySelector("#btn-gl-go-history");
  if (goHistBtn) {
    goHistBtn.addEventListener("click", () => switchTab("history"));
  }

  panel.classList.remove("hidden");
}

/* -------------------- TAB: LỊCH SỬ LÀM BÀI -------------------- */
function renderHistoryTab() {
  document.getElementById("hist-user-label").textContent = state.config.userId || "nhan";
  const history = state.progress.history || [];
  const completedHistory = history.filter((s) => s.status !== "in_progress");
  const statsEntries = Object.entries(state.progress.stats || {});

  const totalSessions = completedHistory.length;
  const totalQuestions = completedHistory.reduce((sum, s) => sum + (s.total || 0), 0);
  const totalPassed = completedHistory.reduce((sum, s) => sum + (s.passed || 0), 0);
  const avgRate = totalQuestions > 0 ? Math.round((totalPassed / totalQuestions) * 100) : 0;

  document.getElementById("hist-overview-grid").innerHTML = `
    <div class="stat-box"><span class="stat-val">${totalSessions}</span><span class="stat-lbl">Phiên đã làm</span></div>
    <div class="stat-box"><span class="stat-val">${totalQuestions}</span><span class="stat-lbl">Tổng lượt câu hỏi</span></div>
    <div class="stat-box"><span class="stat-val">${avgRate}%</span><span class="stat-lbl">Tỷ lệ đạt chung</span></div>
    <div class="stat-box"><span class="stat-val">${statsEntries.length}</span><span class="stat-lbl">Số vị đã từng ôn</span></div>
  `;

  // Weak herbs list
  const weakHerbs = state.herbs.filter((h) => state.progress.stats[h.id]?.weak);
  document.getElementById("hist-weak-count").textContent = weakHerbs.length;
  const weakChips = document.getElementById("hist-weak-chips");
  weakChips.innerHTML = "";
  if (weakHerbs.length === 0) {
    weakChips.innerHTML = `<span class="muted">Hiện không có vị thuốc nào bị đánh dấu sai.</span>`;
    document.getElementById("btn-study-all-weak").disabled = true;
  } else {
    document.getElementById("btn-study-all-weak").disabled = false;
    weakHerbs.forEach((h) => {
      const st = state.progress.stats[h.id];
      weakChips.insertAdjacentHTML(
        "beforeend",
        `<span class="attr-chip selected" style="cursor:default;">${h.ten_vi_thuoc} (${Math.round((st?.lastScore || 0) * 100)}%)</span>`
      );
    });
  }

  // Session history cards
  const listEl = document.getElementById("hist-session-list");
  listEl.innerHTML = "";

  if (history.length === 0) {
    listEl.innerHTML = `<div class="info-box muted">Chưa có phiên làm bài nào được ghi lại. Hoàn thành một phiên ở tab <strong>Luyện tập</strong> để lưu vào lịch sử!</div>`;
    return;
  }

  const inProgressItems = history
    .filter((item) => item.status === "in_progress")
    .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const finishedItems = history.filter((item) => item.status !== "in_progress").reverse();

  [...inProgressItems, ...finishedItems].forEach((item) => {
    const modeLabel = item.mode === "image" ? "🖼️ Thực hành ảnh" : "📝 Lý thuyết";
    const fieldKeys = item.status === "in_progress" ? (item.fields || []) : (item.attributes || []);
    const attrLabels = fieldKeys
      .map((k) => ATTRIBUTES.find((a) => a.key === k)?.label || k)
      .join(", ");

    if (item.status === "in_progress") {
      const total = item.total || (item.queueIds || []).length || 0;
      const doneCount = (item.results || []).length;
      const currentNum = total > 0 ? Math.min((item.currentIndex || 0) + 1, total) : 0;
      const scoreVal = item.score ?? item.passed ?? 0;

      const card = document.createElement("div");
      card.className = "history-card";
      card.innerHTML = `
        <div style="flex: 1; min-width: 240px;">
          <div>
            <strong>${modeLabel}</strong> &bull;
            <span>Đang tạm dừng ở câu <strong>${currentNum}/${total}</strong></span>
            <span class="score-pill partial" style="margin-left: 8px; padding: 2px 9px; font-size: 0.8rem;">Đang học (${scoreVal}/${doneCount})</span>
          </div>
          <div class="history-meta">🕒 ${formatDateTime(item.updatedAt)} &bull; Đặc tính: ${attrLabels || "—"}</div>
        </div>
        <div class="btn-row">
          <button type="button" class="btn btn-primary btn-sm btn-resume-hist">▶️ Học tiếp</button>
          <button type="button" class="btn btn-danger btn-sm btn-delete-hist">🗑️ Xóa</button>
        </div>
      `;

      const resumeBtn = card.querySelector(".btn-resume-hist");
      if (resumeBtn) {
        resumeBtn.addEventListener("click", () => resumeSession(item.id));
      }

      const deleteBtn = card.querySelector(".btn-delete-hist");
      if (deleteBtn) {
        deleteBtn.addEventListener("click", () => {
          state.progress.history = (state.progress.history || []).filter((h) => h.id !== item.id);
          saveProgressLocal();
          if (typeof syncProgressToGitHub === "function") syncProgressToGitHub();
          renderHistoryTab();
          showToast("Đã xóa phiên đang tạm dừng.", "info");
        });
      }

      listEl.appendChild(card);
      return;
    }

    if (item.type === "group_list") {
      const pct = item.total > 0 ? Math.round((item.passed / item.total) * 100) : 0;
      const pillClass = pct >= 80 ? "good" : pct >= 50 ? "partial" : "bad";
      const groupsLabel = (item.groupValues || []).join(", ") || "—";
      const filterLabel = item.filterImage ? " • Đã lọc ảnh" : "";
      const missingText = (item.missingNames || []).length > 0
        ? `<div class="history-wrong-list">Thiếu: ${item.missingNames.join(", ")}</div>`
        : `<div class="history-meta" style="color: var(--success);">✅ Liệt kê đủ toàn bộ tập mục tiêu</div>`;
      const extraText = (item.extraInputs || []).length > 0
        ? `<div class="history-meta">Dư thừa: ${item.extraInputs.join(", ")}</div>`
        : "";

      const card = document.createElement("div");
      card.className = "history-card";
      card.innerHTML = `
        <div style="flex: 1; min-width: 240px;">
          <div>
            <strong>🗂️ Liệt kê nhóm (${item.mode === "image" ? "Ảnh" : "Tên"})</strong> &bull;
            <span>Đúng <strong>${item.passed}/${item.total}</strong> vị</span>
            <span class="score-pill ${pillClass}" style="margin-left: 8px; padding: 2px 9px; font-size: 0.8rem;">${pct}%</span>
          </div>
          <div class="history-meta">🕒 ${formatDateTime(item.finishedAt)} &bull; Phân nhóm: ${groupsLabel}${filterLabel}</div>
          ${missingText}
          ${extraText}
        </div>
      `;
      listEl.appendChild(card);
      return;
    }

    const pct = item.total > 0 ? Math.round((item.passed / item.total) * 100) : 0;
    const pillClass = pct >= 80 ? "good" : pct >= 50 ? "partial" : "bad";

    const wrongNames = (item.wrongIds || [])
      .map((id) => state.herbs.find((h) => h.id === id)?.ten_vi_thuoc)
      .filter(Boolean);

    const card = document.createElement("div");
    card.className = "history-card";
    card.innerHTML = `
      <div style="flex: 1; min-width: 240px;">
        <div>
          <strong>${modeLabel}</strong> &bull;
          <span>Đạt <strong>${item.passed}/${item.total}</strong> câu</span>
          <span class="score-pill ${pillClass}" style="margin-left: 8px; padding: 2px 9px; font-size: 0.8rem;">${pct}%</span>
        </div>
        <div class="history-meta">🕒 ${formatDateTime(item.finishedAt)} &bull; Đặc tính: ${attrLabels || "—"}</div>
        ${
          wrongNames.length > 0
            ? `<div class="history-wrong-list">Chưa đạt: ${wrongNames.join(", ")}</div>`
            : `<div class="history-meta" style="color: var(--success);">✅ Đạt toàn bộ câu trong phiên này</div>`
        }
      </div>
      <div class="btn-row">
        ${
          wrongNames.length > 0
            ? `<button type="button" class="btn btn-secondary btn-sm btn-retry-hist">🔁 Ôn lại câu sai</button>`
            : ""
        }
      </div>
    `;

    const retryBtn = card.querySelector(".btn-retry-hist");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        const herbsToRetry = (item.wrongIds || [])
          .map((id) => state.herbs.find((h) => h.id === id))
          .filter(Boolean);
        if (herbsToRetry.length === 0) {
          showToast("Không tìm thấy dữ liệu các vị thuốc này.", "error");
          return;
        }
        switchTab("study");
        startSession(herbsToRetry);
      });
    }

    listEl.appendChild(card);
  });
}

/* -------------------- STUDY SESSION FLOW -------------------- */
function startSession(customQueue = null) {
  const mode = document.querySelector('input[name="study-mode"]:checked').value;
  const group = document.getElementById("filter-group").value;
  const focus = document.getElementById("filter-focus").value;
  const limit = parseInt(document.getElementById("session-limit").value, 10);
  const clueField = document.getElementById("prompt-clue").value;
  let selectedAttrs = getSelectedAttributes();

  if (selectedAttrs.length === 0) {
    showToast("Vui lòng chọn ít nhất 1 đặc tính để ôn tập!", "error");
    return;
  }

  let pool = customQueue ? [...customQueue] : [...state.herbs];

  if (!customQueue) {
    if (focus === "selected") {
      const pickedSet = new Set(state.progress.selectedIds || []);
      pool = pool.filter((h) => pickedSet.has(h.id));
      if (pool.length === 0) {
        showToast("Bạn chưa tick chọn vị thuốc nào ở tab 'Chọn thuốc ôn'!", "error");
        return;
      }
    }
    if (group !== "ALL") {
      pool = pool.filter((h) => h.nhom_tac_dung === group);
    }
    if (mode === "image" || focus === "has_image") {
      pool = pool.filter((h) => Boolean(h.image));
    }
    if (focus === "weak") {
      const weakPool = pool.filter((h) => state.progress.stats[h.id]?.weak);
      if (weakPool.length > 0) pool = weakPool;
      else showToast("Chưa có vị thuốc nào bị đánh dấu sai, đang dùng toàn bộ danh sách lọc.", "info");
    }

    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    pool = pool.slice(0, limit);
  }

  if (pool.length === 0) {
    showToast(
      mode === "image"
        ? "Chưa có vị thuốc nào có ảnh trong nhóm này. Hãy thêm ảnh ở tab Kho dược liệu!"
        : "Không tìm thấy vị thuốc phù hợp với bộ lọc.",
      "error"
    );
    return;
  }

  state.session = {
    active: true,
    id: `sess_${Date.now()}`,
    mode,
    clueField,
    selectedAttrs,
    queue: pool,
    currentIndex: 0,
    results: [],
    startedAt: new Date().toISOString()
  };

  document.getElementById("study-setup").classList.add("hidden");
  document.getElementById("study-summary").classList.add("hidden");
  document.getElementById("study-arena").classList.remove("hidden");
  renderCurrentQuestion();
}

function renderCurrentQuestion() {
  const { queue, currentIndex, mode, clueField, selectedAttrs } = state.session;
  const herb = queue[currentIndex];
  const total = queue.length;

  document.getElementById("quiz-progress-text").textContent = `Câu ${currentIndex + 1} / ${total}`;
  document.getElementById("quiz-group-tag").textContent = herb.nhom_tac_dung || "Dược liệu";
  document.getElementById("quiz-progress-fill").style.width = `${Math.round(((currentIndex + 1) / total) * 100)}%`;

  const imgWrap = document.getElementById("quiz-image-wrap");
  const imgEl = document.getElementById("quiz-image");
  const clueBox = document.getElementById("quiz-clue-box");

  let askAttrs = [...selectedAttrs];

  if (mode === "image") {
    imgWrap.classList.remove("hidden");
    imgEl.decoding = "async";
    imgEl.src = resolveImageUrl(herb.image);
    clueBox.innerHTML = `<div class="clue-title">Nhận diện dược liệu qua hình ảnh</div><div class="clue-main">Quan sát hình ảnh và điền các đặc tính bên dưới</div>`;
    preloadUpcomingImages(3);
  } else {
    imgWrap.classList.add("hidden");
    const clueMeta = ATTRIBUTES.find((a) => a.key === clueField);
    const clueVal = herb[clueField] || herb.ten_vi_thuoc;
    clueBox.innerHTML = `<div class="clue-title">${clueMeta ? clueMeta.label : "Gợi ý"}</div><div class="clue-main">${clueVal}</div>`;

    if (askAttrs.length > 1) {
      askAttrs = askAttrs.filter((k) => k !== clueField);
    }
  }

  const form = document.getElementById("quiz-form");
  form.innerHTML = "";
  askAttrs.forEach((key, idx) => {
    const meta = ATTRIBUTES.find((a) => a.key === key);
    const isLong = key === "cong_nang" || key === "chu_tri";
    const fieldHtml = isLong
      ? `<textarea class="input textarea" data-attr="${key}" rows="2" placeholder="Nhập ${meta.label.toLowerCase()}..."></textarea>`
      : `<input type="text" class="input" data-attr="${key}" placeholder="Nhập ${meta.label.toLowerCase()}..." ${idx === 0 ? "autofocus" : ""} />`;

    form.insertAdjacentHTML(
      "beforeend",
      `<div class="form-group">
        <label class="field-label">${meta.label}</label>
        ${fieldHtml}
      </div>`
    );
  });

  document.getElementById("grading-result").classList.add("hidden");
  document.getElementById("btn-submit-answer").classList.remove("hidden");
  document.getElementById("btn-submit-answer").disabled = false;
  document.getElementById("btn-skip-question").classList.remove("hidden");
  document.getElementById("btn-next-question").classList.add("hidden");
}

async function handleAnswerSubmit(e) {
  e.preventDefault();
  const herb = state.session.queue[state.session.currentIndex];
  const inputs = [...document.querySelectorAll("#quiz-form [data-attr]")];
  const userAnswers = {};
  inputs.forEach((inp) => {
    userAnswers[inp.dataset.attr] = inp.value.trim();
    inp.disabled = true;
  });

  const btnSubmit = document.getElementById("btn-submit-answer");
  btnSubmit.disabled = true;
  btnSubmit.textContent = "⏳ AI đang chấm...";

  const evaluation = await gradeWithAI(herb, userAnswers);
  btnSubmit.textContent = "✨ Chấm điểm bằng AI";
  btnSubmit.classList.add("hidden");
  document.getElementById("btn-skip-question").classList.add("hidden");
  document.getElementById("btn-next-question").classList.remove("hidden");

  const prev = state.progress.stats[herb.id] || { attempts: 0, correct: 0, lastScore: 0, weak: false };
  const isPass = evaluation.overallScore >= 0.8;
  state.progress.stats[herb.id] = {
    attempts: prev.attempts + 1,
    correct: prev.correct + (isPass ? 1 : 0),
    lastScore: evaluation.overallScore,
    weak: !isPass
  };
  updateStatsUI();
  syncProgressToGitHub();

  state.session.results.push({ herb, evaluation, passed: isPass });

  const panel = document.getElementById("grading-result");
  const pillClass = evaluation.overallScore >= 0.8 ? "good" : evaluation.overallScore >= 0.4 ? "partial" : "bad";
  const pct = Math.round(evaluation.overallScore * 100);

  let html = `
    <div class="grading-header">
      <div>
        <strong>Kết quả đánh giá (${evaluation.usedAI ? "Gemini AI" : "So khớp nội bộ"})</strong>
        <div class="muted" style="font-size:0.82rem;">Vị thuốc: <strong>${herb.ten_vi_thuoc}</strong> (${herb.ten_khoa_hoc || "—"})</div>
      </div>
      <span class="score-pill ${pillClass}">${pct}% điểm</span>
    </div>
  `;

  evaluation.items.forEach((item) => {
    const icon = item.score >= 0.8 ? "✅" : item.score > 0 ? "⚠️" : "❌";
    html += `
      <div class="grade-item">
        <div class="grade-item-top">
          <span>${icon} ${item.label}</span>
          <span>${Math.round(item.score * 100)}%</span>
        </div>
        <div class="grade-detail">Bạn nhập: <strong>${item.userAnswer || "(Trống)"}</strong></div>
        <div class="grade-detail">Đáp án chuẩn: <strong>${item.expected || "(Chưa có dữ liệu)"}</strong></div>
        <div class="grade-detail" style="margin-top:3px; color:#21573f;"><em>${item.feedback}</em></div>
      </div>
    `;
  });

  panel.innerHTML = html;
  panel.classList.remove("hidden");
}

function saveInProgressSession(silent = false) {
  const sess = state.session;
  if (!sess || !sess.active || !Array.isArray(sess.queue) || sess.queue.length === 0) return;
  if (sess.currentIndex >= sess.queue.length) return;

  if (!sess.id) sess.id = `sess_${Date.now()}`;
  if (!Array.isArray(state.progress.history)) state.progress.history = [];

  const compactResults = (sess.results || []).map((r) => ({
    herbId: r.herb?.id || r.herbId || "",
    passed: Boolean(r.passed),
    overallScore: Number(r.evaluation?.overallScore ?? r.overallScore ?? 0)
  }));
  const passedCount = compactResults.filter((r) => r.passed).length;

  const snapshot = {
    id: sess.id,
    status: "in_progress",
    updatedAt: new Date().toISOString(),
    mode: sess.mode,
    clueMode: sess.clueField,
    fields: [...(sess.selectedAttrs || [])],
    queueIds: sess.queue.map((h) => h.id),
    currentIndex: sess.currentIndex,
    total: sess.queue.length,
    results: compactResults,
    score: passedCount,
    passed: passedCount
  };

  const existingIdx = state.progress.history.findIndex((item) => item.id === sess.id);
  if (existingIdx !== -1) {
    state.progress.history[existingIdx] = snapshot;
  } else {
    state.progress.history.push(snapshot);
  }

  if (state.progress.history.length > 100) {
    state.progress.history = state.progress.history.slice(-100);
  }

  saveProgressLocal();
  if (typeof syncProgressToGitHub === "function") {
    syncProgressToGitHub();
  }
  if (!silent) {
    showToast("Đã lưu tiến trình phiên hiện tại!", "success");
  }
}

function resumeSession(sessionId) {
  const saved = (state.progress.history || []).find((item) => item.id === sessionId);
  if (!saved) {
    showToast("Không tìm thấy phiên học đã lưu.", "error");
    return;
  }

  const queue = (saved.queueIds || [])
    .map((id) => state.herbs.find((h) => h.id === id))
    .filter(Boolean);

  if (queue.length === 0) {
    showToast("Không khôi phục được danh sách vị thuốc cho phiên này.", "error");
    return;
  }

  const mode = saved.mode || "theory";
  const clueField = saved.clueMode || saved.clueField || "ten_vi_thuoc";
  const fields = Array.isArray(saved.fields) && saved.fields.length > 0
    ? [...saved.fields]
    : getSelectedAttributes();

  const modeRadio = document.querySelector(`input[name="study-mode"][value="${mode}"]`);
  if (modeRadio) modeRadio.checked = true;

  const clueSelect = document.getElementById("prompt-clue");
  if (clueSelect && clueField) clueSelect.value = clueField;

  document.querySelectorAll("#attr-checkboxes input").forEach((cb) => {
    cb.checked = fields.includes(cb.value);
    cb.closest(".attr-chip").classList.toggle("selected", cb.checked);
  });

  const safeIndex = Math.max(0, Math.min(Number(saved.currentIndex) || 0, queue.length - 1));
  const restoredResults = (saved.results || []).map((r) => ({
    herb: r.herb || state.herbs.find((h) => h.id === r.herbId) || null,
    herbId: r.herbId || r.herb?.id || "",
    passed: Boolean(r.passed),
    evaluation: r.evaluation || { overallScore: Number(r.overallScore ?? 0) }
  }));

  state.session = {
    active: true,
    id: saved.id,
    mode,
    clueField,
    selectedAttrs: fields,
    queue,
    currentIndex: safeIndex,
    results: restoredResults,
    startedAt: saved.startedAt || saved.updatedAt || new Date().toISOString()
  };

  switchTab("study");
  document.getElementById("study-setup").classList.add("hidden");
  document.getElementById("study-summary").classList.add("hidden");
  document.getElementById("study-arena").classList.remove("hidden");
  renderCurrentQuestion();
}

function nextQuestion() {
  state.session.currentIndex++;
  if (state.session.currentIndex >= state.session.queue.length) {
    finishSession();
  } else {
    saveInProgressSession(true);
    renderCurrentQuestion();
  }
}

function finishSession() {
  const finishedSessionId = state.session.id;
  state.session.active = false;

  document.getElementById("study-arena").classList.add("hidden");
  document.getElementById("study-summary").classList.remove("hidden");

  const results = state.session.results;
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const wrongHerbs = results
    .filter((r) => !r.passed)
    .map((r) => r.herb || state.herbs.find((h) => h.id === r.herbId))
    .filter(Boolean);

  if (total > 0) {
    if (!Array.isArray(state.progress.history)) state.progress.history = [];
    if (finishedSessionId) {
      state.progress.history = state.progress.history.filter((item) => item.id !== finishedSessionId);
    }
    state.progress.history.push({
      id: finishedSessionId || `sess_${Date.now()}`,
      finishedAt: new Date().toISOString(),
      mode: state.session.mode,
      attributes: [...state.session.selectedAttrs],
      total,
      passed,
      wrongIds: wrongHerbs.map((h) => h.id)
    });
    // Giữ tối đa 100 phiên gần nhất để file tiến độ luôn gọn nhẹ
    if (state.progress.history.length > 100) {
      state.progress.history = state.progress.history.slice(-100);
    }
    syncProgressToGitHub();
  }

  document.getElementById("summary-subtitle").textContent = `Bạn đã hoàn thành ${total} câu hỏi trong phiên ôn tập này.`;
  document.getElementById("summary-stats").innerHTML = `
    <div class="stat-box"><span class="stat-val">${total}</span><span class="stat-lbl">Tổng số câu</span></div>
    <div class="stat-box"><span class="stat-val">${passed}</span><span class="stat-lbl">Đạt (&ge;80%)</span></div>
    <div class="stat-box"><span class="stat-val warn">${wrongHerbs.length}</span><span class="stat-lbl">Cần ôn lại</span></div>
  `;

  const retryBtn = document.getElementById("btn-retry-wrong");
  if (wrongHerbs.length > 0) {
    retryBtn.classList.remove("hidden");
    retryBtn.onclick = () => startSession(wrongHerbs);
  } else {
    retryBtn.classList.add("hidden");
  }
}

/* -------------------- DATABASE TABLE & CRUD -------------------- */
function renderDatabaseTable() {
  const query = document.getElementById("db-search").value.trim().toLowerCase();
  const group = document.getElementById("db-filter-group").value;
  const status = document.getElementById("db-filter-status").value;

  let filtered = state.herbs.filter((h) => {
    if (group !== "ALL" && h.nhom_tac_dung !== group) return false;
    if (status === "has_image" && !h.image) return false;
    if (status === "no_image" && h.image) return false;
    if (status === "incomplete" && h.quy_kinh && h.bo_phan_dung && h.cong_nang && h.chu_tri) return false;
    if (status === "weak" && !state.progress.stats[h.id]?.weak) return false;

    if (query) {
      const hay = [
        h.ten_vi_thuoc,
        h.ten_khoa_hoc,
        h.nhom_tac_dung,
        h.phan_nhom_nho,
        h.tu_khi,
        h.ngu_vi,
        h.quy_kinh,
        h.cong_nang,
        h.ten_khac
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  document.getElementById("db-result-count").textContent = `Đang hiển thị ${filtered.length} / ${state.herbs.length} vị thuốc`;

  const tbody = document.getElementById("db-tbody");
  tbody.innerHTML = "";

  filtered.forEach((h) => {
    const tr = document.createElement("tr");
    const imgHtml = h.image
      ? `<img src="${resolveImageUrl(h.image)}" alt="${h.ten_vi_thuoc}" class="thumb-img" loading="lazy" />`
      : `<div class="thumb-empty">Trống</div>`;

    tr.innerHTML = `
      <td>${h.stt || "—"}</td>
      <td>${imgHtml}</td>
      <td>
        <strong>${h.ten_vi_thuoc}</strong>
        <div class="latin-name">${h.ten_khoa_hoc || ""}</div>
      </td>
      <td>
        <div>${h.nhom_tac_dung || "—"}</div>
        <small class="muted">${h.phan_nhom_nho || ""}</small>
      </td>
      <td>
        <div><strong>Khí:</strong> ${h.tu_khi || "—"} &bull; <strong>Vị:</strong> ${h.ngu_vi || "—"}</div>
        <div><strong>Quy kinh:</strong> ${h.quy_kinh || "—"}</div>
      </td>
      <td><div class="clamp-2">${h.cong_nang || "<span class='muted'>Chưa nhập</span>"}</div></td>
      <td style="text-align:right;">
        <button type="button" class="btn btn-secondary btn-sm btn-edit-row">✏️ Sửa</button>
      </td>
    `;
    tr.querySelector(".btn-edit-row").addEventListener("click", () => openEditModal(h.id));
    tbody.appendChild(tr);
  });
}

/* -------------------- EDIT MODAL & TWO-WAY IMAGE SYNC -------------------- */
function openEditModal(herbId = null) {
  const modal = document.getElementById("edit-modal");
  const isNew = !herbId;
  const herb = isNew
    ? {
        id: "",
        stt: state.herbs.length + 1,
        ten_vi_thuoc: "",
        ten_khoa_hoc: "",
        nhom_tac_dung: "",
        phan_nhom_nho: "",
        tu_khi: "",
        ngu_vi: "",
        quy_kinh: "",
        bo_phan_dung: "",
        cong_nang: "",
        chu_tri: "",
        ten_khac: "",
        ten_han_pinyin: "",
        image: ""
      }
    : state.herbs.find((h) => h.id === herbId);

  if (!herb) return;

  state.pendingImageBlob = null;
  state.imageMarkedForRemoval = false;
  state.previousImagePath = herb.image || "";

  document.getElementById("modal-title").textContent = isNew ? "Thêm vị thuốc mới" : `Chỉnh sửa: ${herb.ten_vi_thuoc}`;
  document.getElementById("edit-id").value = herb.id;
  document.getElementById("btn-delete-herb").classList.toggle("hidden", isNew);

  ATTRIBUTES.forEach((attr) => {
    const el = document.getElementById(`edit-${attr.key}`);
    if (el) el.value = herb[attr.key] || "";
  });

  document.getElementById("edit-image-url").value = herb.image || "";
  document.getElementById("edit-img-file").value = "";
  updateModalImagePreview(herb.image);

  modal.classList.remove("hidden");
}

function updateModalImagePreview(src) {
  const img = document.getElementById("edit-img-preview");
  const placeholder = document.getElementById("edit-img-placeholder");
  const btnRemove = document.getElementById("btn-remove-img");

  if (src) {
    img.src = resolveImageUrl(src);
    img.classList.remove("hidden");
    placeholder.classList.add("hidden");
    btnRemove.classList.remove("hidden");
  } else {
    img.src = "";
    img.classList.add("hidden");
    placeholder.classList.remove("hidden");
    btnRemove.classList.add("hidden");
  }
}

async function handleImageFileSelect(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const compressed = await compressImageToBase64(file, 800, 0.82);
    state.pendingImageBlob = compressed.base64;
    state.pendingImageExt = compressed.ext;
    state.imageMarkedForRemoval = false;
    updateModalImagePreview(compressed.dataUrl);
    document.getElementById("edit-img-status").textContent = "Đã nén ảnh sẵn sàng. Bấm 'Lưu & Ghi đè nguồn' để tải lên GitHub.";
  } catch (err) {
    showToast("Không thể đọc file ảnh: " + err.message, "error");
  }
}

function handleRemoveImageClick() {
  state.pendingImageBlob = null;
  state.imageMarkedForRemoval = true;
  document.getElementById("edit-image-url").value = "";
  updateModalImagePreview("");
  document.getElementById("edit-img-status").textContent = "Ảnh sẽ bị gỡ bỏ (và xóa khỏi GitHub nếu có) khi bấm Lưu.";
}

async function handleSaveHerb(e) {
  e.preventDefault();
  const btnSave = document.getElementById("btn-save-herb");
  btnSave.disabled = true;
  btnSave.textContent = "⏳ Đang lưu & đồng bộ...";

  try {
    const existingId = document.getElementById("edit-id").value;
    const tenViThuoc = document.getElementById("edit-ten_vi_thuoc").value.trim();
    const isNew = !existingId;
    const herbId = isNew
      ? `dl_${String(state.herbs.length + 1).padStart(3, "0")}_${slugify(tenViThuoc)}`
      : existingId;

    let finalImagePath = document.getElementById("edit-image-url").value.trim();

    if (state.pendingImageBlob) {
      if (hasGitHubConfig()) {
        const newImgPath = `images/${herbId}_${Date.now()}.${state.pendingImageExt}`;
        await githubPutFile(newImgPath, state.pendingImageBlob, `Thêm ảnh vị thuốc ${tenViThuoc}`);
        if (state.previousImagePath && state.previousImagePath !== newImgPath) {
          await githubDeleteFile(state.previousImagePath, `Xóa ảnh cũ của ${tenViThuoc}`);
        }
        finalImagePath = newImgPath;
      } else {
        finalImagePath = `data:image/webp;base64,${state.pendingImageBlob}`;
      }
    } else if (state.imageMarkedForRemoval) {
      if (hasGitHubConfig() && state.previousImagePath) {
        await githubDeleteFile(state.previousImagePath, `Xóa ảnh vị thuốc ${tenViThuoc}`);
      }
      finalImagePath = "";
    }

    const updatedObj = {
      id: herbId,
      stt: isNew ? state.herbs.length + 1 : state.herbs.find((h) => h.id === herbId)?.stt || 0,
      image: finalImagePath
    };

    ATTRIBUTES.forEach((attr) => {
      const el = document.getElementById(`edit-${attr.key}`);
      updatedObj[attr.key] = el ? el.value.trim() : "";
    });

    if (isNew) {
      state.herbs.push(updatedObj);
    } else {
      const idx = state.herbs.findIndex((h) => h.id === herbId);
      if (idx !== -1) state.herbs[idx] = updatedObj;
      const qIdx = state.session.queue.findIndex((h) => h.id === herbId);
      if (qIdx !== -1) state.session.queue[qIdx] = updatedObj;
    }

    await syncHerbsToGitHub(`${isNew ? "Thêm" : "Cập nhật"} vị thuốc: ${tenViThuoc}`);
    populateGroupSelects();
    renderDatabaseTable();
    renderSelectionTable();
    if (state.session.active) renderCurrentQuestion();

    document.getElementById("edit-modal").classList.add("hidden");
    showToast(`Đã lưu "${tenViThuoc}" và đồng bộ dữ liệu nguồn!`, "success");
  } catch (err) {
    console.error(err);
    showToast("Lỗi khi lưu vị thuốc: " + err.message, "error");
  } finally {
    btnSave.disabled = false;
    btnSave.textContent = "💾 Lưu & Ghi đè nguồn";
  }
}

async function handleDeleteHerb() {
  const herbId = document.getElementById("edit-id").value;
  const herb = state.herbs.find((h) => h.id === herbId);
  if (!herb) return;
  if (!confirm(`Bạn chắc chắn muốn xóa vị thuốc "${herb.ten_vi_thuoc}" khỏi dữ liệu nguồn?`)) return;

  if (hasGitHubConfig() && herb.image) {
    await githubDeleteFile(herb.image, `Xóa ảnh khi xóa vị thuốc ${herb.ten_vi_thuoc}`);
  }
  state.herbs = state.herbs.filter((h) => h.id !== herbId);
  await syncHerbsToGitHub(`Xóa vị thuốc: ${herb.ten_vi_thuoc}`);
  populateGroupSelects();
  renderDatabaseTable();
  renderSelectionTable();
  document.getElementById("edit-modal").classList.add("hidden");
  showToast(`Đã xóa "${herb.ten_vi_thuoc}"`, "info");
}

/* -------------------- SETTINGS & INITIALIZATION -------------------- */
function loadLocalState() {
  try {
    const savedCfg = JSON.parse(localStorage.getItem(STORAGE_KEYS.CONFIG) || "null");
    if (savedCfg) Object.assign(state.config, savedCfg);

    const savedHerbs = JSON.parse(localStorage.getItem(STORAGE_KEYS.HERBS) || "null");
    if (Array.isArray(savedHerbs)) state.herbs = savedHerbs;

    const savedProg = JSON.parse(localStorage.getItem(STORAGE_KEYS.PROGRESS) || "null");
    if (savedProg && typeof savedProg === "object") {
      state.progress = {
        updatedAt: savedProg.updatedAt || null,
        stats: savedProg.stats || {},
        selectedIds: Array.isArray(savedProg.selectedIds) ? savedProg.selectedIds : [],
        history: Array.isArray(savedProg.history) ? savedProg.history : []
      };
    }
  } catch (e) {
    console.warn("Lỗi đọc localStorage:", e);
  }
}

function fillSettingsForm() {
  document.getElementById("cfg-user-id").value = state.config.userId || "nhan";
  document.getElementById("cfg-owner").value = state.config.owner || "";
  document.getElementById("cfg-repo").value = state.config.repo || "";
  document.getElementById("cfg-branch").value = state.config.branch || "main";
  document.getElementById("cfg-data-path").value = state.config.dataPath || "duoc_lieu.json";
  document.getElementById("cfg-gh-token").value = state.config.ghToken || "";
  document.getElementById("cfg-gemini-key").value = state.config.geminiKey || "";
  document.getElementById("cfg-gemini-model").value = state.config.geminiModel || "gemini-flash-latest";
}

function bindEvents() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  // Attribute presets
  document.getElementById("btn-preset-basic").addEventListener("click", () => {
    const basics = ["ten_vi_thuoc", "tu_khi", "ngu_vi", "quy_kinh"];
    document.querySelectorAll("#attr-checkboxes input").forEach((cb) => {
      cb.checked = basics.includes(cb.value);
      cb.closest(".attr-chip").classList.toggle("selected", cb.checked);
    });
  });

  document.getElementById("btn-preset-all").addEventListener("click", () => {
    document.querySelectorAll("#attr-checkboxes input").forEach((cb) => {
      cb.checked = true;
      cb.closest(".attr-chip").classList.add("selected");
    });
  });

  document.getElementById("btn-preset-clear").addEventListener("click", () => {
    document.querySelectorAll("#attr-checkboxes input").forEach((cb) => {
      cb.checked = false;
      cb.closest(".attr-chip").classList.remove("selected");
    });
  });

  // Quiz controls
  document.getElementById("btn-start-session").addEventListener("click", () => startSession());
  document.getElementById("quiz-form").addEventListener("submit", handleAnswerSubmit);
  document.getElementById("btn-skip-question").addEventListener("click", () => {
    document.getElementById("quiz-form").dispatchEvent(new Event("submit"));
  });
  document.getElementById("btn-next-question").addEventListener("click", nextQuestion);
  document.getElementById("btn-pause-save-session").addEventListener("click", () => {
    saveInProgressSession(false);
    state.session.active = false;
    document.getElementById("study-arena").classList.add("hidden");
    document.getElementById("study-summary").classList.add("hidden");
    document.getElementById("study-setup").classList.remove("hidden");
    switchTab("history");
    renderHistoryTab();
  });
  document.getElementById("btn-exit-session").addEventListener("click", () => {
    if (state.session.results.length > 0) {
      finishSession();
    } else {
      state.session.active = false;
      document.getElementById("study-arena").classList.add("hidden");
      document.getElementById("study-setup").classList.remove("hidden");
    }
  });
  document.getElementById("btn-back-setup").addEventListener("click", () => {
    state.session.active = false;
    document.getElementById("study-summary").classList.add("hidden");
    document.getElementById("study-setup").classList.remove("hidden");
  });
  document.getElementById("btn-quick-edit-current").addEventListener("click", () => {
    const herb = state.session.queue[state.session.currentIndex];
    if (herb) openEditModal(herb.id);
  });

  // Selection tab controls
  document.getElementById("sel-search").addEventListener("input", renderSelectionTable);
  document.getElementById("sel-filter-group").addEventListener("change", () => {
    populateSubgroupSelect();
    renderSelectionTable();
  });
  document.getElementById("sel-filter-subgroup").addEventListener("change", renderSelectionTable);
  document.getElementById("sel-sort").addEventListener("change", renderSelectionTable);

  document.getElementById("sel-master-checkbox").addEventListener("change", (e) => {
    const visible = getFilteredSortedSelectionHerbs();
    const set = new Set(state.progress.selectedIds || []);
    visible.forEach((h) => {
      if (e.target.checked) set.add(h.id);
      else set.delete(h.id);
    });
    state.progress.selectedIds = [...set];
    scheduleSelectionSync();
    renderSelectionTable();
  });

  document.getElementById("btn-sel-visible").addEventListener("click", () => {
    const visible = getFilteredSortedSelectionHerbs();
    const set = new Set(state.progress.selectedIds || []);
    visible.forEach((h) => set.add(h.id));
    state.progress.selectedIds = [...set];
    scheduleSelectionSync();
    renderSelectionTable();
    showToast(`Đã chọn thêm ${visible.length} vị thuốc đang hiển thị.`, "success");
  });

  document.getElementById("btn-unsel-visible").addEventListener("click", () => {
    const visible = getFilteredSortedSelectionHerbs();
    const set = new Set(state.progress.selectedIds || []);
    visible.forEach((h) => set.delete(h.id));
    state.progress.selectedIds = [...set];
    scheduleSelectionSync();
    renderSelectionTable();
  });

  document.getElementById("btn-sel-clear-all").addEventListener("click", () => {
    if ((state.progress.selectedIds || []).length === 0) return;
    state.progress.selectedIds = [];
    scheduleSelectionSync();
    renderSelectionTable();
    showToast("Đã bỏ chọn toàn bộ danh sách.", "info");
  });

  document.getElementById("btn-start-selected-study").addEventListener("click", () => {
    const pickedSet = new Set(state.progress.selectedIds || []);
    const pickedHerbs = state.herbs.filter((h) => pickedSet.has(h.id));
    if (pickedHerbs.length === 0) {
      showToast("Vui lòng tick chọn ít nhất 1 vị thuốc để bắt đầu ôn!", "error");
      return;
    }
    for (let i = pickedHerbs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pickedHerbs[i], pickedHerbs[j]] = [pickedHerbs[j], pickedHerbs[i]];
    }
    switchTab("study");
    startSession(pickedHerbs);
  });

  // Group list & image practice tab controls
  document.getElementById("gl-filter-image").addEventListener("change", (e) => {
    syncGroupListFilterCheckboxes(e.target.checked);
    populateGroupListSelect();
  });
  document.getElementById("gl-arena-filter-image").addEventListener("change", (e) => {
    syncGroupListFilterCheckboxes(e.target.checked);
    populateGroupListSelect();
    if (state.groupList.groupValue) {
      state.groupList.records = getGroupListTargetRecords(state.groupList.groupValue, state.groupList.filterImage);
      renderGroupListArena(false);
      const resPanel = document.getElementById("gl-result");
      if (!resPanel.classList.contains("hidden") && !state.groupList.finished) {
        const res = gradeGroupListAnswer(state.groupList.records, document.getElementById("gl-answer-input").value);
        renderGroupListResult(res);
      }
    }
  });
  document.getElementById("gl-group-value").addEventListener("change", () => {
    state.groupList.selectedGroups = [];
    updateGroupListMultiSummary();
  });
  document.getElementById("btn-gl-open-multi").addEventListener("click", () => {
    const listEl = document.getElementById("gl-multi-list");
    if (listEl) listEl.dataset.initialized = "0";
    openGroupListMultiModal();
  });
  document.getElementById("gl-multi-search").addEventListener("input", () => {
    const listEl = document.getElementById("gl-multi-list");
    renderGroupListMultiList(listEl?._selectedSet || null);
  });
  document.getElementById("btn-gl-multi-all").addEventListener("click", () => {
    const listEl = document.getElementById("gl-multi-list");
    const set = listEl?._selectedSet || new Set();
    listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.checked = true;
      set.add(cb.value);
      cb.closest(".attr-chip")?.classList.add("selected");
    });
    const countEl = document.getElementById("gl-multi-count");
    if (countEl) countEl.textContent = `Đã chọn ${set.size} phân nhóm nhỏ`;
  });
  document.getElementById("btn-gl-multi-clear").addEventListener("click", () => {
    const listEl = document.getElementById("gl-multi-list");
    const set = listEl?._selectedSet || new Set();
    set.clear();
    listEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      cb.checked = false;
      cb.closest(".attr-chip")?.classList.remove("selected");
    });
    const countEl = document.getElementById("gl-multi-count");
    if (countEl) countEl.textContent = "Đã chọn 0 phân nhóm nhỏ";
  });
  const closeMultiModal = () => document.getElementById("gl-multi-modal").classList.add("hidden");
  document.getElementById("btn-gl-multi-close").addEventListener("click", closeMultiModal);
  document.getElementById("btn-gl-multi-cancel").addEventListener("click", closeMultiModal);
  document.getElementById("btn-gl-multi-apply").addEventListener("click", () => {
    const listEl = document.getElementById("gl-multi-list");
    const picked = [...(listEl?._selectedSet || [])];
    state.groupList.selectedGroups = picked;
    updateGroupListMultiSummary();
    closeMultiModal();
    if (picked.length > 0) {
      showToast(`Đã chọn ${picked.length} phân nhóm nhỏ.`, "success");
    }
  });
  document.getElementById("btn-gl-start").addEventListener("click", () => startGroupListSession(false));
  document.getElementById("btn-gl-random-next").addEventListener("click", () => startGroupListSession(true));
  document.getElementById("btn-gl-back-setup").addEventListener("click", () => {
    document.getElementById("gl-arena").classList.add("hidden");
    document.getElementById("gl-setup").classList.remove("hidden");
  });
  document.getElementById("gl-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = document.getElementById("gl-answer-input").value;
    const res = gradeGroupListAnswer(state.groupList.records || [], raw);
    renderGroupListResult(res);
  });
  document.getElementById("btn-gl-reveal").addEventListener("click", () => {
    const res = gradeGroupListAnswer(state.groupList.records || [], document.getElementById("gl-answer-input").value);
    renderGroupListResult(res);
  });

  // History tab controls
  document.getElementById("btn-sync-history-now").addEventListener("click", async () => {
    await pullAllFromGitHub(true);
    updateStatsUI();
    updateSelectedBadges();
    renderHistoryTab();
  });

  document.getElementById("btn-study-all-weak").addEventListener("click", () => {
    const weakHerbs = state.herbs.filter((h) => state.progress.stats[h.id]?.weak);
    if (weakHerbs.length === 0) return;
    switchTab("study");
    startSession(weakHerbs);
  });

  document.getElementById("btn-clear-history").addEventListener("click", async () => {
    if (!confirm("Xóa toàn bộ nhật ký các phiên đã làm? (Thống kê từng vị thuốc vẫn được giữ nguyên)")) return;
    state.progress.history = [];
    renderHistoryTab();
    await syncProgressToGitHub();
    showToast("Đã xóa nhật ký phiên làm bài.", "info");
  });

  // Database filters
  document.getElementById("db-search").addEventListener("input", renderDatabaseTable);
  document.getElementById("db-filter-group").addEventListener("change", renderDatabaseTable);
  document.getElementById("db-filter-status").addEventListener("change", renderDatabaseTable);
  document.getElementById("btn-add-herb").addEventListener("click", () => openEditModal(null));
  document.getElementById("btn-export-json").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state.herbs, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "duoc_lieu.json";
    a.click();
  });

  // Modal events
  document.getElementById("btn-close-modal").addEventListener("click", () =>
    document.getElementById("edit-modal").classList.add("hidden")
  );
  document.getElementById("btn-cancel-modal").addEventListener("click", () =>
    document.getElementById("edit-modal").classList.add("hidden")
  );
  document.getElementById("edit-img-file").addEventListener("change", handleImageFileSelect);
  document.getElementById("btn-remove-img").addEventListener("click", handleRemoveImageClick);
  document.getElementById("edit-image-url").addEventListener("input", (e) => {
    state.pendingImageBlob = null;
    state.imageMarkedForRemoval = false;
    updateModalImagePreview(e.target.value.trim());
  });
  document.getElementById("edit-herb-form").addEventListener("submit", handleSaveHerb);
  document.getElementById("btn-delete-herb").addEventListener("click", handleDeleteHerb);

  // Settings events
  document.getElementById("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    state.config = {
      userId: document.getElementById("cfg-user-id").value.trim() || "nhan",
      owner: document.getElementById("cfg-owner").value.trim(),
      repo: document.getElementById("cfg-repo").value.trim(),
      branch: document.getElementById("cfg-branch").value.trim() || "main",
      dataPath: document.getElementById("cfg-data-path").value.trim() || "duoc_lieu.json",
      ghToken: document.getElementById("cfg-gh-token").value.trim(),
      geminiKey: document.getElementById("cfg-gemini-key").value.trim(),
      geminiModel: document.getElementById("cfg-gemini-model").value
    };
    localStorage.setItem(STORAGE_KEYS.CONFIG, JSON.stringify(state.config));
    showToast("Đã lưu cấu hình định danh!", "success");
    await pullAllFromGitHub(true);
    populateGroupSelects();
    updateStatsUI();
    renderDatabaseTable();
    renderSelectionTable();
    renderHistoryTab();
  });

  document.getElementById("btn-force-pull").addEventListener("click", async () => {
    await pullAllFromGitHub(true);
    populateGroupSelects();
    updateStatsUI();
    renderDatabaseTable();
    renderSelectionTable();
    renderHistoryTab();
  });

  document.getElementById("btn-force-push").addEventListener("click", async () => {
    await syncHerbsToGitHub("Đồng bộ thủ công toàn bộ dữ liệu dược liệu");
    await syncProgressToGitHub();
    showToast("Đã đẩy toàn bộ dữ liệu & tiến độ lên GitHub!", "success");
  });

  document.getElementById("import-json-file").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const imported = JSON.parse(ev.target.result);
        if (!Array.isArray(imported)) throw new Error("File JSON phải là một mảng danh sách vị thuốc.");
        state.herbs = imported;
        localStorage.setItem(STORAGE_KEYS.HERBS, JSON.stringify(state.herbs));
        populateGroupSelects();
        renderDatabaseTable();
        renderSelectionTable();
        showToast(`Đã nạp thành công ${imported.length} vị thuốc!`, "success");
        if (hasGitHubConfig()) {
          await syncHerbsToGitHub("Nạp dữ liệu duoc_lieu.json mới");
        }
      } catch (err) {
        showToast("Lỗi đọc file JSON: " + err.message, "error");
      }
    };
    reader.readAsText(file);
  });
}

/* -------------------- BOOTSTRAP -------------------- */
(async function init() {
  loadLocalState();
  fillSettingsForm();
  renderAttributeChips();
  bindEvents();

  await pullAllFromGitHub(false);
  populateGroupSelects();
  populateGroupListSelect();
  updateStatsUI();
  renderDatabaseTable();
  renderSelectionTable();
  renderHistoryTab();
})();
