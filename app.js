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
    geminiModel: "gemini-2.5-flash"
  },
  herbs: [],
  progress: {
    updatedAt: null,
    stats: {} // { [herbId]: { attempts: 0, correct: 0, lastScore: 0, weak: false } }
  },
  session: {
    active: false,
    mode: "theory",
    clueField: "ten_vi_thuoc",
    selectedAttrs: [],
    queue: [],
    currentIndex: 0,
    results: []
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

async function syncProgressToGitHub() {
  state.progress.updatedAt = new Date().toISOString();
  localStorage.setItem(STORAGE_KEYS.PROGRESS, JSON.stringify(state.progress));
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
      state.progress = JSON.parse(base64ToUtf8(progFile.content));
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
  const norm = (s) =>
    (s || "")
      .toLowerCase()
      .replace(/^(tên thuốc|vị thuốc|quy kinh|tứ khí|ngũ vị|công năng|chủ trị)\s*:\s*/i, "")
      .replace(/[•\-()]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const expNorm = norm(expected);
  const actNorm = norm(actual);
  if (!expNorm && !actNorm) return { score: 1, status: "correct", feedback: "Không có dữ liệu yêu cầu." };
  if (!actNorm) return { score: 0, status: "wrong", feedback: "Chưa nhập câu trả lời." };
  if (expNorm === actNorm) return { score: 1, status: "correct", feedback: "Chính xác hoàn toàn." };

  const expTokens = expNorm.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean);
  const actTokens = actNorm.split(/[,;\n]+/).map((t) => t.trim()).filter(Boolean);

  if (expTokens.length > 1) {
    let matched = 0;
    expTokens.forEach((et) => {
      if (actTokens.some((at) => at === et || et.includes(at) || at.includes(et))) {
        matched++;
      }
    });
    const ratio = matched / expTokens.length;
    if (ratio >= 0.99) return { score: 1, status: "correct", feedback: "Đủ các ý chính (chấp nhận đảo thứ tự)." };
    if (ratio >= 0.4) {
      return {
        score: Number(ratio.toFixed(2)),
        status: "partial",
        feedback: `Đúng ${matched}/${expTokens.length} ý chính. Kiểm tra lại phần còn thiếu.`
      };
    }
  }

  if (expNorm.includes(actNorm) && actNorm.length >= 3) {
    return { score: 0.85, status: "correct", feedback: "Khớp nội dung cốt lõi (bỏ qua từ phụ)." };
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
    const model = state.config.geminiModel || "gemini-2.5-flash";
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

    if (!res.ok) throw new Error(`Gemini API HTTP ${res.status}`);
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
    const parsed = JSON.parse(rawText);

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

  selStudy.innerHTML = `<option value="ALL">Tất cả nhóm tác dụng (${state.herbs.length} vị)</option>`;
  selDb.innerHTML = `<option value="ALL">Tất cả nhóm tác dụng</option>`;

  groups.forEach((g) => {
    const count = state.herbs.filter((h) => h.nhom_tac_dung === g).length;
    selStudy.insertAdjacentHTML("beforeend", `<option value="${g}">${g} (${count})</option>`);
    selDb.insertAdjacentHTML("beforeend", `<option value="${g}">${g} (${count})</option>`);
  });

  document.getElementById("badge-count").textContent = state.herbs.length;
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
    mode,
    clueField,
    selectedAttrs,
    queue: pool,
    currentIndex: 0,
    results: []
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
    imgEl.src = resolveImageUrl(herb.image);
    clueBox.innerHTML = `<div class="clue-title">Nhận diện dược liệu qua hình ảnh</div><div class="clue-main">Quan sát hình ảnh và điền các đặc tính bên dưới</div>`;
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

function nextQuestion() {
  state.session.currentIndex++;
  if (state.session.currentIndex >= state.session.queue.length) {
    finishSession();
  } else {
    renderCurrentQuestion();
  }
}

function finishSession() {
  document.getElementById("study-arena").classList.add("hidden");
  document.getElementById("study-summary").classList.remove("hidden");

  const results = state.session.results;
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const wrongHerbs = results.filter((r) => !r.passed).map((r) => r.herb);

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
    if (savedProg && savedProg.stats) state.progress = savedProg;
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
  document.getElementById("cfg-gemini-model").value = state.config.geminiModel || "gemini-2.5-flash";
}

function bindEvents() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".nav-tab").forEach((t) => t.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
      if (btn.dataset.tab === "database") renderDatabaseTable();
    });
  });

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

  document.getElementById("btn-start-session").addEventListener("click", () => startSession());
  document.getElementById("quiz-form").addEventListener("submit", handleAnswerSubmit);
  document.getElementById("btn-skip-question").addEventListener("click", () => {
    document.getElementById("quiz-form").dispatchEvent(new Event("submit"));
  });
  document.getElementById("btn-next-question").addEventListener("click", nextQuestion);
  document.getElementById("btn-exit-session").addEventListener("click", () => {
    state.session.active = false;
    document.getElementById("study-arena").classList.add("hidden");
    document.getElementById("study-setup").classList.remove("hidden");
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
  });

  document.getElementById("btn-force-pull").addEventListener("click", async () => {
    await pullAllFromGitHub(true);
    populateGroupSelects();
    updateStatsUI();
    renderDatabaseTable();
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
  updateStatsUI();
  renderDatabaseTable();
})();
