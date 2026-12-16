/* صاحبي — منطق الواجهة */
(function () {
  "use strict";

  var CFG = window.SANAD_CONFIG || {};
  var sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
  });

  var $ = function (id) { return document.getElementById(id); };
  function on(id, ev, fn) { var el = $(id); if (el) el.addEventListener(ev, fn); }

  var state = {
    user: null,
    conversations: [],
    conversationId: null,
    conversationAgent: null,
    messages: [],
    memories: [],
    files: [],
    agents: [],
    settings: null,
    models: [],
    attach: null,
    useSearch: false,
    sending: false,
    authMode: "login",
    displayName: ""
  };

  /* ---------------- helpers ---------------- */
  var toastTimer = null;
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3800);
  }

  function authHint(msg, ok) {
    var h = $("auth-hint");
    h.textContent = msg || "";
    h.classList.toggle("is-ok", !!ok);
  }

  function authErrorText(err) {
    var m = (err && err.message ? err.message : String(err || "")).toLowerCase();
    if (m.indexOf("invalid login") >= 0) return "البريد أو كلمة المرور غير صحيحة.";
    if (m.indexOf("email not confirmed") >= 0) return "الحساب محتاج تأكيد البريد. راجع بريدك.";
    if (m.indexOf("already registered") >= 0 || m.indexOf("user already") >= 0) return "البريد مسجّل بالفعل. جرّب الدخول.";
    if (m.indexOf("password") >= 0) return "كلمة المرور ضعيفة: ٦ أحرف على الأقل.";
    if (m.indexOf("rate limit") >= 0) return "محاولات كثيرة. استنى شوية وجرّب تاني.";
    if (m.indexOf("failed to fetch") >= 0) return "مش قادر أوصل للسيرفر. اتأكد من الاتصال.";
    return err && err.message ? err.message : "حصل خطأ غير متوقع.";
  }

  function scrollBottom() {
    var box = $("messages");
    box.scrollTop = box.scrollHeight;
  }

  function friendlyError(j) {
    var code = j && (j.error || j.code);
    if (code === "no_key") return "مفيش مفتاح Gemini محفوظ. أضفه من الإعدادات.";
    if (code === "unauthorized") return "الجلسة انتهت. سجّل الدخول تاني.";
    if (code === "bad_key") return "المفتاح مرفوض. اتأكد منه في الإعدادات.";
    if (code === "quota") return "الحصة اليومية خلصت. جرّب تاني بعد شوية.";
    if (code === "model_error") return "الموديل مش متاح دلوقتي. جرّب تاني.";
    if (j && j.detail && window.console) console.warn("chat error:", j.detail);
    return "مش قادر أرد دلوقتي. جرّب تاني بعد لحظة.";
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error("failed to load " + src)); };
      document.head.appendChild(s);
    });
  }

  /* ---------------- screens ---------------- */
  function showScreen(name) {
    ["auth", "chat", "memory", "files", "settings"].forEach(function (key) {
      $("screen-" + key).hidden = key !== name;
    });
    $("bottom-nav").hidden = !state.user;
    Array.prototype.forEach.call(document.querySelectorAll(".nav-btn"), function (b) {
      b.classList.toggle("is-active", b.dataset.screen === name);
    });
    if (name === "chat") scrollBottom();
  }

  /* ---------------- auth ---------------- */
  function setAuthMode(mode) {
    state.authMode = mode;
    Array.prototype.forEach.call(document.querySelectorAll("[data-auth-tab]"), function (b) {
      b.classList.toggle("is-active", b.dataset.authTab === mode);
    });
    $("btn-auth-submit").textContent = mode === "signup" ? "إنشاء حساب" : "دخول";
    $("auth-password").autocomplete = mode === "signup" ? "new-password" : "current-password";
    authHint("");
  }

  function setAuthBusy(busy) {
    $("btn-auth-submit").disabled = busy;
    $("btn-auth-submit").textContent = busy ? "لحظة…" : (state.authMode === "signup" ? "إنشاء حساب" : "دخول");
  }

  async function submitAuth(e) {
    e.preventDefault();
    var email = $("auth-email").value.trim();
    var password = $("auth-password").value;
    if (!email || email.indexOf("@") < 0) return authHint("اكتب بريد إلكتروني صحيح.");
    if (!password || password.length < 6) return authHint("كلمة المرور ٦ أحرف على الأقل.");
    setAuthBusy(true);
    authHint("");
    try {
      if (state.authMode === "signup") {
        var res = await sb.auth.signUp({ email: email, password: password });
        if (res.error) throw res.error;
        if (!res.data.session) authHint("تم إنشاء الحساب. راجع بريدك لتأكيد الحساب ثم سجّل الدخول.", true);
      } else {
        var login = await sb.auth.signInWithPassword({ email: email, password: password });
        if (login.error) throw login.error;
      }
    } catch (err) {
      authHint(authErrorText(err));
    } finally {
      setAuthBusy(false);
    }
  }

  /* ---------------- data ---------------- */
  async function loadSettings() {
    var res = await sb.from("user_settings").select("user_id,gemini_key,groq_key,model").eq("user_id", state.user.id).maybeSingle();
    state.settings = res.data || null;
    renderSettings();
  }

  async function loadConversations() {
    var res = await sb.from("conversations").select("id,title,agent_id,updated_at").order("updated_at", { ascending: false }).limit(50);
    state.conversations = res.data || [];
    renderConversations();
  }

  async function loadMessages(id) {
    var res = await sb.from("messages").select("id,role,content,created_at").eq("conversation_id", id).order("created_at", { ascending: true });
    state.messages = res.data || [];
    renderMessages();
  }

  async function loadMemories() {
    var res = await sb.from("memories").select("id,fact,created_at").order("created_at", { ascending: false }).limit(100);
    state.memories = res.data || [];
    renderMemories();
  }

  async function loadFiles() {
    var res = await sb.from("files").select("id,name,mime,size,created_at").order("created_at", { ascending: false }).limit(60);
    state.files = res.data || [];
    renderFiles();
  }

  async function loadAgents() {
    var res = await sb.from("agents").select("id,slug,name,description").order("created_at", { ascending: true });
    state.agents = res.data || [];
    renderAgents();
  }

  /* ---------------- render: chat ---------------- */
  function parseImageMessage(content) {
    var m = /^\[image\]\s*([^|]*)\|(\d+)/.exec(content || "");
    if (!m) return null;
    return { prompt: m[1].trim(), url: imageUrlFor(m[1].trim(), Number(m[2])) };
  }

  function renderMessages() {
    var box = $("messages");
    box.innerHTML = "";
    if (!state.messages.length) {
      var empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML =
        '<div class="empty-mark">ص</div>' +
        "<h3>أهلاً" + (state.displayName ? " " + state.displayName : "") + "</h3>" +
        "<p>اكتب أول رسالة، وصاحبي يرد عليك ويحفظ اللي يلزم في الذاكرة.</p>";
      box.appendChild(empty);
      return;
    }
    state.messages.forEach(function (m) {
      var opts = {};
      var parsed = parseImageMessage(m.content);
      if (parsed) opts.imageUrl = parsed.url;
      box.appendChild(bubbleFor(m.role, m.content, opts).row);
    });
    scrollBottom();
  }

  function linkifyInto(el, text) {
    var re = /(https?:\/\/[^\s)]+)/g;
    var last = 0;
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      var a = document.createElement("a");
      a.href = m[1];
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = m[1];
      el.appendChild(a);
      last = m.index + m[1].length;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
  }

  function addSpeakButton(bubble, text) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "speak-btn";
    btn.textContent = "🔊 اسمع";
    var synth = window.speechSynthesis;
    var audio = null;

    function fallbackSpeak() {
      if (!synth || typeof window.SpeechSynthesisUtterance !== "function") return false;
      var v = (synth.getVoices() || []).find(function (x) { return (x.lang || "").indexOf("ar") === 0; });
      if (!v) return false;
      synth.cancel();
      var u = new window.SpeechSynthesisUtterance(text.slice(0, 1200));
      u.lang = "ar-EG";
      u.voice = v;
      synth.speak(u);
      return true;
    }

    btn.addEventListener("click", async function () {
      if (audio && !audio.paused) { audio.pause(); audio.currentTime = 0; btn.textContent = "🔊 اسمع"; return; }
      if (audio) { audio.play(); btn.textContent = "⏸ وقّف"; return; }
      btn.disabled = true;
      btn.textContent = "…بجهّز الصوت";
      try {
        var sres = await sb.auth.getSession();
        var stok = sres.data.session ? sres.data.session.access_token : "";
        var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
          method: "POST",
          headers: { "Content-Type": "application/json", "apikey": CFG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + stok },
          body: JSON.stringify({ mode: "tts", text: text.slice(0, 800), conversation_id: state.conversationId })
        });
        var j = res.ok ? await res.json() : null;
        if (j && j.audio_base64) {
          audio = new Audio("data:" + (j.mime || "audio/wav") + ";base64," + j.audio_base64);
          audio.addEventListener("ended", function () { btn.textContent = "🔊 اسمع"; });
          await audio.play();
          btn.textContent = "⏸ وقّف";
          btn.disabled = false;
          return;
        }
      } catch (e) { /* احتياطي */ }
      btn.disabled = false;
      if (!fallbackSpeak()) {
        btn.textContent = "🔇 الصوت مش متاح";
        btn.title = "مفيش صوت عربي متاح دلوقتي";
        setTimeout(function () { btn.textContent = "🔊 اسمع"; }, 2500);
        return;
      }
      btn.textContent = "🔊 اسمع";
    });
    bubble.appendChild(btn);
  }


  function imageUrlFor(prompt, seed) {
    return "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt.slice(0, 400)) +
      "?width=768&height=768&nologo=true&seed=" + (seed || 1);
  }

  function bubbleFor(role, text, opts) {
    opts = opts || {};
    var row = document.createElement("div");
    row.className = "msg " + (role === "user" ? "msg-user" : "msg-assistant");
    var bubble = document.createElement("div");
    bubble.className = "bubble" + (opts.error ? " is-error" : "");
    if (opts.typing) {
      bubble.innerHTML = '<span class="typing"><i></i><i></i><i></i></span><span class="typing-label">بيفكر…</span>';
    } else if (opts.imageUrl) {
      bubble.textContent = text;
      var img = document.createElement("img");
      img.className = "gen-img";
      img.alt = "صورة مولّدة";
      img.src = opts.imageUrl;
      bubble.appendChild(img);
    } else {
      linkifyInto(bubble, text);
      if (role === "assistant" && text) addSpeakButton(bubble, text);
    }
    row.appendChild(bubble);
    return { row: row, bubble: bubble };
  }

  function appendBubble(role, text, opts) {
    var box = $("messages");
    var empty = box.querySelector(".empty-state");
    if (empty) box.removeChild(empty);
    var made = bubbleFor(role, text, opts);
    box.appendChild(made.row);
    scrollBottom();
    return made.bubble;
  }

  function renderConversations() {
    var list = $("conv-list");
    list.innerHTML = "";
    if (!state.conversations.length) {
      var p = document.createElement("p");
      p.className = "mem-empty";
      p.textContent = "مفيش محادثات لسه.";
      list.appendChild(p);
      return;
    }
    state.conversations.forEach(function (c) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "conv-item" + (c.id === state.conversationId ? " is-active" : "");
      var when = c.updated_at ? new Date(c.updated_at).toLocaleString("ar-EG", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
      var title = document.createElement("span");
      title.textContent = c.title || "محادثة";
      var small = document.createElement("small");
      small.textContent = when;
      btn.appendChild(title);
      btn.appendChild(small);
      btn.addEventListener("click", function () {
        openConversation(c.id);
        $("sheet-conversations").hidden = true;
      });
      list.appendChild(btn);
    });
  }

  function agentName(agentId) {
    var a = state.agents.find(function (x) { return x.id === agentId; });
    return a ? a.name : "";
  }

  function renderAgents() {
    var list = $("agent-list");
    list.innerHTML = "";
    var direct = document.createElement("button");
    direct.type = "button";
    direct.className = "conv-item";
    var dTitle = document.createElement("span");
    dTitle.textContent = "صاحبي مباشرة";
    var dSmall = document.createElement("small");
    dSmall.textContent = "محادثة عادية بدون وكيل";
    direct.appendChild(dTitle);
    direct.appendChild(dSmall);
    direct.addEventListener("click", function () {
      $("sheet-agents").hidden = true;
      startAgentChat(null);
    });
    list.appendChild(direct);

    state.agents.forEach(function (a) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "conv-item";
      var t = document.createElement("span");
      t.textContent = a.name;
      var s = document.createElement("small");
      s.textContent = a.description || "";
      btn.appendChild(t);
      btn.appendChild(s);
      btn.addEventListener("click", function () {
        $("sheet-agents").hidden = true;
        startAgentChat(a);
      });
      list.appendChild(btn);
    });
  }

  async function openConversation(id) {
    state.conversationId = id;
    var conv = state.conversations.find(function (c) { return c.id === id; });
    state.conversationAgent = conv && conv.agent_id ? conv.agent_id : null;
    $("chat-title").textContent = state.conversationAgent ? (agentName(state.conversationAgent) || "وكيل") : "صاحبي";
    await loadMessages(id);
    renderConversations();
    $("chat-sub").textContent = "محادثة محفوظة";
  }

  async function createConversation(agent) {
    var payload = { user_id: state.user.id, title: agent ? "محادثة مع " + agent.name : "محادثة جديدة" };
    if (agent) payload.agent_id = agent.id;
    var res = await sb.from("conversations").insert(payload).select("id,title,agent_id,updated_at").single();
    if (res.error) { toast("تعذر إنشاء محادثة: " + res.error.message); return null; }
    state.conversations.unshift(res.data);
    state.conversationId = res.data.id;
    state.conversationAgent = agent ? agent.id : null;
    state.messages = [];
    renderMessages();
    renderConversations();
    $("chat-title").textContent = agent ? agent.name : "صاحبي";
    $("chat-sub").textContent = agent ? "وكيل: " + agent.name : "جاهز";
    return res.data.id;
  }

  async function startAgentChat(agent) {
    showScreen("chat");
    await createConversation(agent);
    $("input").focus();
  }

  /* ---------------- send ---------------- */
  function setAttach(file, text) {
    state.attach = { name: file, text: text || "" };
    $("attach-chip").textContent = file;
    $("attach-bar").hidden = false;
  }

  function clearAttach() {
    state.attach = null;
    $("attach-bar").hidden = true;
  }

  async function sendMessage(e) {
    if (e) e.preventDefault();
    var input = $("input");
    var text = input.value.trim();
    if (!text || state.sending) return;

    if (!state.settings || !state.settings.gemini_key) {
      toast("أضف مفتاح Gemini من الإعدادات الأول.");
      showScreen("settings");
      return;
    }

    if (!state.conversationId) {
      var made = await createConversation(null);
      if (!made) return;
    }

    var outgoing = text;
    if (state.attach) {
      var excerpt = (state.attach.text || "").slice(0, 8000);
      outgoing = text + "\n\n[محتوى الملف: " + state.attach.name + "]\n" + excerpt;
    }

    input.value = "";
    autoGrow();
    clearAttach();
    state.sending = true;
    $("btn-send").disabled = true;
    $("chat-sub").textContent = "بيكتب…";

    state.messages.push({ role: "user", content: text, created_at: new Date().toISOString() });
    appendBubble("user", text);

    var ins = await sb.from("messages").insert({
      conversation_id: state.conversationId,
      user_id: state.user.id,
      role: "user",
      content: outgoing
    });
    if (ins.error) toast("الرسالة لم تُحفظ: " + ins.error.message);

    if (state.messages.filter(function (m) { return m.role === "user"; }).length === 1) {
      var title = text.length > 60 ? text.slice(0, 60) + "…" : text;
      await sb.from("conversations").update({ title: title, updated_at: new Date().toISOString() }).eq("id", state.conversationId);
      var conv = state.conversations.find(function (c) { return c.id === state.conversationId; });
      if (conv) conv.title = title;
      renderConversations();
    }

    var bubble = appendBubble("assistant", "", { typing: true });
    var full = "";

    try {
      var sessionRes = await sb.auth.getSession();
      var token = sessionRes.data.session ? sessionRes.data.session.access_token : "";
      var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CFG.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token
        },
        body: JSON.stringify({ mode: "chat", conversation_id: state.conversationId, message: outgoing, use_search: !!state.useSearch })
      });

      if (!res.ok) {
        var msg = "مش قادر أرد دلوقتي. جرّب تاني بعد لحظة.";
        try { msg = friendlyError(await res.json()); } catch (_) { /* default */ }
        bubble.classList.add("is-error");
        bubble.textContent = msg;
        state.messages.push({ role: "assistant", content: msg, created_at: new Date().toISOString() });
        return;
      }

      full = await res.text();
      bubble.textContent = "";
      linkifyInto(bubble, full);
      addSpeakButton(bubble, full);
      scrollBottom();
      if (!full.trim()) {
        bubble.classList.add("is-error");
        bubble.textContent = "الرد رجع فاضي. جرّب تاني.";
        return;
      }
      state.messages.push({ role: "assistant", content: full, created_at: new Date().toISOString() });
      extractMemory();
    } catch (err) {
      bubble.classList.add("is-error");
      bubble.textContent = "انقطع الاتصال. اتأكد من النت وجرّب تاني.";
    } finally {
      state.sending = false;
      $("btn-send").disabled = false;
      $("chat-sub").textContent = "جاهز";
      loadConversations();
    }
  }

  function toggleSearch() {
    state.useSearch = !state.useSearch;
    var b = $("btn-search");
    if (b) b.classList.toggle("is-active", state.useSearch);
    toast(state.useSearch ? "البحث في الإنترنت مفعّل" : "البحث اتقفل");
  }

  async function sendImage() {
    var prompt = $("input").value.trim();
    if (!prompt) { toast("اكتب وصف الصورة الأول."); return; }
    if (!state.settings || (!state.settings.gemini_key && !state.settings.groq_key)) {
      toast("أضف مفتاح من الإعدادات الأول (المحادثة بتشتغل بالمفتاح).");
      showScreen("settings");
      return;
    }
    if (!state.conversationId) {
      var made = await createConversation(null);
      if (!made) return;
    }
    $("input").value = "";
    autoGrow();
    var seed = Math.floor(Math.random() * 100000);
    var shown = "صورة: " + prompt;

    state.messages.push({ role: "user", content: shown, created_at: new Date().toISOString() });
    appendBubble("user", shown);
    await sb.from("messages").insert({ conversation_id: state.conversationId, user_id: state.user.id, role: "user", content: shown });

    var bubble = appendBubble("assistant", "بجهّز الصورة…", { typing: true });

    var url = "";
    var promptEn = "";
    var busy = false;
    try {
      var sres = await sb.auth.getSession();
      var stok = sres.data.session ? sres.data.session.access_token : "";
      var ires = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "apikey": CFG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + stok },
        body: JSON.stringify({ mode: "image", prompt: prompt, seed: seed, conversation_id: state.conversationId })
      });
      if (ires.ok) {
        var ij = await ires.json();
        if (ij) {
          if (ij.image_base64) url = "data:" + (ij.mime || "image/png") + ";base64," + ij.image_base64;
          else if (ij.image_url) url = ij.image_url;
          if (ij.prompt_en) promptEn = ij.prompt_en;
          if (ij.busy) busy = true;
        }
      }
    } catch (e) { /* نكمل بالرابط المباشر */ }

    if (busy || !url) {
      bubble.classList.remove("is-typing");
      bubble.classList.add("is-error");
      bubble.textContent = busy
        ? "مولّد الصور مشغول دلوقتي (صورة كل ٤٥ ثانية مجانًا). استنى ثانية وجرّب تاني."
        : "مش قادر أولّد الصورة دلوقتي. جرّب تاني بعد لحظة.";
      state.messages.push({ role: "assistant", content: bubble.textContent, created_at: new Date().toISOString() });
      await sb.from("messages").insert({ conversation_id: state.conversationId, user_id: state.user.id, role: "assistant", content: bubble.textContent });
      return;
    }

    var finalPrompt = promptEn || prompt;
    bubble.classList.remove("is-typing");
    bubble.textContent = finalPrompt;
    var img = document.createElement("img");
    img.alt = "صورة مولّدة";
    img.loading = "lazy";
    img.src = url;
    img.addEventListener("error", function () {
      bubble.textContent = "مولّد الصور مشغول أو الحد اليومي خلص. استنى دقيقة وجرّب تاني.";
      bubble.classList.add("is-error");
    });
    bubble.appendChild(img);

    await sb.from("messages").insert({ conversation_id: state.conversationId, user_id: state.user.id, role: "assistant", content: "[image] " + finalPrompt + "|" + seed });
    loadConversations();
  }


  var micState = { rec: null, chunks: [], active: false };

  async function startMic() {
    var btn = $("btn-mic");
    if (micState.active) { stopMic(); return; }
    if (!navigator.mediaDevices || !window.MediaRecorder) {
      if (btn) { btn.disabled = true; btn.title = "المتصفح مش بيدعم التسجيل"; }
      toast("المتصفح ده مش بيدعم التسجيل. افتح من Chrome على الموبايل.");
      return;
    }
    try {
      var stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      var mime = window.MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      var rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      micState.rec = rec;
      micState.chunks = [];
      micState.active = true;
      if (btn) { btn.classList.add("is-active"); btn.textContent = "⏹ وقّف"; }
      rec.ondataavailable = function (e) { if (e.data && e.data.size) micState.chunks.push(e.data); };
      rec.onstop = async function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        micState.active = false;
        if (btn) { btn.classList.remove("is-active"); btn.textContent = "صوت"; }
        var blob = new Blob(micState.chunks, { type: rec.mimeType || "audio/webm" });
        if (!blob.size) return;
        toast("بفرّغ الكلام…");
        try {
          var b64 = await blobToBase64(blob);
          var sres = await sb.auth.getSession();
          var stok = sres.data.session ? sres.data.session.access_token : "";
          var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
            method: "POST",
            headers: { "Content-Type": "application/json", "apikey": CFG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + stok },
            body: JSON.stringify({ mode: "stt", audio_base64: b64, audio_mime: blob.type || "audio/webm", conversation_id: state.conversationId })
          });
          var j = res.ok ? await res.json() : null;
          var txt = j && j.text ? String(j.text).trim() : "";
          if (txt) {
            var input = $("input");
            input.value = (input.value + " " + txt).trim();
            autoGrow();
            toast("اتكتب اللي قلته");
          } else {
            toast("مقدرتش أسمع كلام واضح. جرّب تاني.");
          }
        } catch (e) {
          toast("حصلت مشكلة في تحويل الكلام.");
        }
      };
      rec.start();
      toast("بتسجّل… دوس تاني لما تخلص");
    } catch (e) {
      micState.active = false;
      if (btn) { btn.classList.remove("is-active"); btn.textContent = "صوت"; }
      toast("مش قادر أفتح الميكروفون. اسمح للموقع بالميكروفون.");
    }
  }

  function stopMic() {
    if (micState.rec && micState.rec.state !== "inactive") micState.rec.stop();
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || "");
        resolve(s.indexOf(",") >= 0 ? s.split(",")[1] : s);
      };
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }


  async function extractMemory() {
    try {
      var sessionRes = await sb.auth.getSession();
      var token = sessionRes.data.session ? sessionRes.data.session.access_token : "";
      var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CFG.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token
        },
        body: JSON.stringify({ mode: "extract", conversation_id: state.conversationId })
      });
      if (!res.ok) return;
      var data = await res.json();
      if (data && data.saved && data.saved.length) {
        toast("حفظت في الذاكرة: " + data.saved.length + " معلومة جديدة");
        await loadMemories();
      }
    } catch (_) { /* best effort */ }
  }

  /* ---------------- memory ---------------- */
  function renderMemories() {
    var list = $("mem-list");
    list.innerHTML = "";
    if (!state.memories.length) {
      var p = document.createElement("p");
      p.className = "mem-empty";
      p.textContent = "الذاكرة فاضية. صاحبي بيحفظ الحقائق المهمة من المحادثات، وتقدر تضيف حاجة بنفسك.";
      list.appendChild(p);
      return;
    }
    state.memories.forEach(function (m) {
      var item = document.createElement("div");
      item.className = "mem-item";
      var span = document.createElement("span");
      span.textContent = m.fact;
      var del = document.createElement("button");
      del.type = "button";
      del.className = "mem-del";
      del.setAttribute("aria-label", "حذف");
      del.textContent = "✕";
      del.addEventListener("click", async function () {
        var res = await sb.from("memories").delete().eq("id", m.id);
        if (res.error) { toast("تعذر الحذف: " + res.error.message); return; }
        state.memories = state.memories.filter(function (x) { return x.id !== m.id; });
        renderMemories();
      });
      item.appendChild(span);
      item.appendChild(del);
      list.appendChild(item);
    });
  }

  async function addMemory(e) {
    e.preventDefault();
    var input = $("memory-input");
    var fact = input.value.trim();
    if (!fact) return;
    var res = await sb.from("memories").insert({ user_id: state.user.id, fact: fact }).select("id,fact,created_at").single();
    if (res.error) { toast("تعذر الحفظ: " + res.error.message); return; }
    input.value = "";
    state.memories.unshift(res.data);
    renderMemories();
    toast("اتحفظت في الذاكرة");
  }

  /* ---------------- files ---------------- */
  function renderFiles() {
    var list = $("file-list");
    list.innerHTML = "";
    if (!state.files.length) {
      var p = document.createElement("p");
      p.className = "mem-empty";
      p.textContent = "مفيش ملفات مرفوعة. ارفع ملف من فوق عشان تقرأ نصه في المحادثة.";
      list.appendChild(p);
      return;
    }
    state.files.forEach(function (f) {
      var item = document.createElement("div");
      item.className = "mem-item";
      var span = document.createElement("span");
      var size = "";
      if (f.size) size = f.size < 1024 ? " · " + f.size + " بايت" : " · " + Math.round(f.size / 1024) + " ك.ب";
      span.textContent = f.name + size;
      var actions = document.createElement("span");
      actions.className = "file-actions";
      var use = document.createElement("button");
      use.type = "button";
      use.className = "mem-del";
      use.textContent = "استخدم";
      use.setAttribute("aria-label", "استخدم في المحادثة");
      use.addEventListener("click", function () { useFile(f); });
      var del = document.createElement("button");
      del.type = "button";
      del.className = "mem-del";
      del.textContent = "✕";
      del.setAttribute("aria-label", "حذف");
      del.addEventListener("click", function () { deleteFile(f); });
      actions.appendChild(use);
      actions.appendChild(del);
      item.appendChild(span);
      item.appendChild(actions);
      list.appendChild(item);
    });
  }

  async function extractText(file) {
    var name = file.name.toLowerCase();
    if (name.endsWith(".pdf")) {
      await loadScript("https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js");
      if (!window.pdfjsLib) throw new Error("pdf.js");
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
      var buf = await file.arrayBuffer();
      var pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
      var out = [];
      var pages = Math.min(pdf.numPages, 20);
      for (var i = 1; i <= pages; i++) {
        var page = await pdf.getPage(i);
        var content = await page.getTextContent();
        out.push(content.items.map(function (it) { return it.str; }).join(" "));
      }
      return out.join("\n\n").slice(0, 30000);
    }
    var text = await file.text();
    return text.slice(0, 30000);
  }

  async function uploadFile(file) {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { toast("الحد ١٠ ميجا للملف."); return; }
    $("file-hint").textContent = "بقرأ الملف…";
    var extracted = "";
    try {
      extracted = await extractText(file);
    } catch (e) {
      extracted = "";
      toast("مقدرتش أقرأ نص الملف، هيتحفظ من غير نص.");
    }
    $("file-hint").textContent = "برفع…";
    var path = state.user.id + "/" + Date.now() + "-" + file.name.replace(/[^\w.\-\u0600-\u06FF]/g, "_");
    var up = await sb.storage.from("sahabi-files").upload(path, file, { upsert: false });
    if (up.error) {
      $("file-hint").textContent = "الرفع فشل: " + up.error.message;
      return;
    }
    var row = await sb.from("files").insert({
      user_id: state.user.id,
      name: file.name,
      mime: file.type || "",
      size: file.size,
      storage_path: path,
      extracted_text: extracted
    }).select("id,name,mime,size,created_at").single();
    if (row.error) { toast("تعذر حفظ بيانات الملف: " + row.error.message); return; }
    state.files.unshift(row.data);
    renderFiles();
    $("file-hint").textContent = "تم الرفع ✓ — تقدر تستخدمه في المحادثة.";
    toast("الملف اترفع");
  }

  async function useFile(f) {
    var res = await sb.from("files").select("extracted_text").eq("id", f.id).maybeSingle();
    var text = res.data && res.data.extracted_text ? res.data.extracted_text : "";
    if (!text) { toast("الملف ده مفيهوش نص مقروء."); return; }
    setAttach(f.name, text);
    showScreen("chat");
    toast("الملف جاهز — اكتب سؤالك وابعته");
  }

  async function deleteFile(f) {
    var del = await sb.from("files").delete().eq("id", f.id);
    if (del.error) { toast("تعذر الحذف: " + del.error.message); return; }
    await sb.storage.from("sahabi-files").remove([f.storage_path]);
    state.files = state.files.filter(function (x) { return x.id !== f.id; });
    renderFiles();
    toast("الملف اتحذف");
  }

  /* ---------------- settings ---------------- */
  function renderSettings() {
    if (!state.user) return;
    $("settings-email").textContent = state.user.email || "—";
    var s = state.settings || {};
    $("settings-key-state").textContent = s.gemini_key ? "محفوظ ✓" : "غير مضاف";
    $("settings-groq-state").textContent = s.groq_key ? "محفوظ ✓" : "غير مضاف";
    $("settings-openrouter-state").textContent = s.openrouter_key ? "محفوظ ✓" : "غير مضاف";
    $("settings-openrouter").placeholder = s.openrouter_key ? "•••••••• (محفوظ)" : "sk-or-…";
    $("settings-cf-id").value = s.cf_account_id || "";
    var extras = [["tavily","tavily_key"],["deepgram","deepgram_key"],["ocrspace","ocrspace_key"],["hf","huggingface_key"],["llamaparse","llamaparse_key"]];
    var have = [];
    extras.forEach(function (pair) {
      var el = $("settings-" + pair[0]);
      if (!el) return;
      var saved = !!(s[pair[1]] || "").trim();
      el.placeholder = saved ? "•••••••• (محفوظ)" : el.placeholder.replace(" (محفوظ)", "");
      if (saved) have.push(pair[0]);
    });
    var st = $("settings-extra-state");
    if (st) st.textContent = have.length ? have.join(", ") : "مفيش مفاتيح";
    $("settings-cf-token").placeholder = s.cf_token ? "•••••••• (محفوظ)" : "token";
    $("settings-key").placeholder = s.gemini_key ? "•••••••• (محفوظ — اكتب مفتاح جديد للتغيير)" : "AIza…";
    $("settings-groq").placeholder = s.groq_key ? "•••••••• (محفوظ)" : "gsk_…";
    $("settings-name").value = state.displayName || "";
    renderModelSelect();
  }

  function renderModelSelect() {
    var sel = $("settings-model-select");
    var current = (state.settings && state.settings.model) || "";
    sel.innerHTML = "";
    var auto = document.createElement("option");
    auto.value = "";
    auto.textContent = "تلقائي";
    sel.appendChild(auto);
    state.models.forEach(function (m) {
      var o = document.createElement("option");
      o.value = m;
      o.textContent = m;
      sel.appendChild(o);
    });
    if (current && !state.models.includes(current)) {
      var o2 = document.createElement("option");
      o2.value = current;
      o2.textContent = current;
      sel.appendChild(o2);
    }
    sel.value = current;
  }

  async function saveKey() {
    var key = $("settings-key").value.trim();
    if (!key) { toast("الصق المفتاح الأول."); return; }
    var res = await sb.from("user_settings").upsert({ user_id: state.user.id, gemini_key: key, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (res.error) { toast("تعذر حفظ المفتاح: " + res.error.message); return; }
    $("settings-key").value = "";
    await loadSettings();
    toast("اتحفظ مفتاح Gemini");
    checkModels();
  }

  async function saveGroq() {
    var key = $("settings-groq").value.trim();
    if (!key) { toast("الصق مفتاح Groq الأول."); return; }
    var res = await sb.from("user_settings").upsert({ user_id: state.user.id, groq_key: key, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (res.error) { toast("تعذر حفظ المفتاح: " + res.error.message); return; }
    $("settings-groq").value = "";
    await loadSettings();
    loadProviders();
    toast("اتحفظ مفتاح Groq كبديل تلقائي");
  }

  async function saveOpenrouter() {
    var key = $("settings-openrouter").value.trim();
    if (!key) { toast("الصق المفتاح الأول."); return; }
    var res = await sb.from("user_settings").upsert({ user_id: state.user.id, openrouter_key: key, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (res.error) { toast("تعذر حفظ المفتاح: " + res.error.message); return; }
    $("settings-openrouter").value = "";
    await loadSettings();
    toast("اتحفظ مفتاح OpenRouter");
  }

  async function saveCloudflare() {
    var id = $("settings-cf-id").value.trim();
    var token = $("settings-cf-token").value.trim();
    if (!id || !token) { toast("اكتب Account ID والتوكن."); return; }
    var res = await sb.from("user_settings").upsert({ user_id: state.user.id, cf_account_id: id, cf_token: token, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (res.error) { toast("تعذر الحفظ: " + res.error.message); return; }
    $("settings-cf-token").value = "";
    await loadSettings();
    toast("اتحفظت بيانات Cloudflare (هتشتغل لما الحساب يتأكد)");
  }

  async function saveExtras() {
    var patch = { user_id: state.user.id, updated_at: new Date().toISOString() };
    var map = [["settings-tavily","tavily_key"],["settings-deepgram","deepgram_key"],["settings-ocrspace","ocrspace_key"],["settings-hf","huggingface_key"],["settings-llamaparse","llamaparse_key"]];
    var count = 0;
    map.forEach(function (pair) {
      var el = $(pair[0]);
      if (el && el.value.trim()) { patch[pair[1]] = el.value.trim(); count++; }
    });
    if (!count) { toast("اكتب مفتاح واحد على الأقل."); return; }
    var res = await sb.from("user_settings").upsert(patch, { onConflict: "user_id" });
    if (res.error) { toast("تعذر الحفظ: " + res.error.message); return; }
    map.forEach(function (pair) { var el = $(pair[0]); if (el) el.value = ""; });
    await loadSettings();
    toast("اتحفظ " + count + " مفتاح");
  }

  async function saveName() {
    var name = $("settings-name").value.trim();
    var res = await sb.from("profiles").upsert({ id: state.user.id, display_name: name }, { onConflict: "id" });
    if (res.error) { toast("تعذر حفظ الاسم: " + res.error.message); return; }
    state.displayName = name;
    toast("اتحفظ الاسم");
    renderMessages();
  }

  async function saveModel() {
    var val = $("settings-model-select").value;
    var res = await sb.from("user_settings").upsert({ user_id: state.user.id, model: val || null, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    if (res.error) { toast("تعذر حفظ الموديل: " + res.error.message); return; }
    await loadSettings();
    toast(val ? "الموديل: " + val : "الموديل: تلقائي");
  }

  async function loadProviders() {
    var box = $("provider-status");
    if (!box) return;
    try {
      var sessionRes = await sb.auth.getSession();
      var token = sessionRes.data.session ? sessionRes.data.session.access_token : "";
      var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json", "apikey": CFG.SUPABASE_ANON_KEY, "Authorization": "Bearer " + token },
        body: JSON.stringify({ mode: "providers" })
      });
      if (!res.ok) { box.innerHTML = '<p class="mem-empty">تعذر جلب الحالة</p>'; return; }
      var data = await res.json();
      box.innerHTML = "";
      (data.providers || []).forEach(function (p) {
        var row = document.createElement("div");
        row.className = "prov-item";
        var left = document.createElement("span");
        left.className = "prov-name";
        left.textContent = p.name;
        var use = document.createElement("span");
        use.className = "prov-use";
        use.textContent = p.use || "";
        var right = document.createElement("span");
        right.className = "prov-badge " + (p.active ? "on" : "off");
        right.textContent = p.active ? "مفعّل" : "معطّل — محتاج مفتاح";
        var nameWrap = document.createElement("span");
        nameWrap.appendChild(left);
        nameWrap.appendChild(document.createTextNode(" "));
        nameWrap.appendChild(use);
        row.appendChild(nameWrap);
        row.appendChild(right);
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = '<p class="mem-empty">تعذر جلب الحالة</p>';
    }
  }

  async function checkModels() {
    try {
      var sessionRes = await sb.auth.getSession();
      var token = sessionRes.data.session ? sessionRes.data.session.access_token : "";
      var res = await fetch(CFG.SUPABASE_URL + "/functions/v1/" + (CFG.FUNCTION_NAME || "chat"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": CFG.SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token
        },
        body: JSON.stringify({ mode: "models" })
      });
      var data = await res.json();
      if (!res.ok) { toast(friendlyError(data)); return; }
      state.models = data.available || [];
      await loadSettings();
      toast("الموديلات المتاحة: " + state.models.length);
    } catch (err) {
      toast("فحص الموديلات فشل. اتأكد من النت.");
    }
  }

  async function logout() {
    await sb.auth.signOut();
  }

  /* ---------------- boot ---------------- */
  async function enterApp() {
    if (!state.user) return;
    $("bottom-nav").hidden = false;
    showScreen("chat");
    autoGrow();
    var prof = await sb.from("profiles").select("display_name").eq("id", state.user.id).maybeSingle();
    state.displayName = prof.data && prof.data.display_name ? prof.data.display_name : "";
    await Promise.all([loadSettings(), loadConversations()]);
    if (state.conversations.length) {
      await openConversation(state.conversations[0].id);
    } else {
      state.conversationId = null;
      state.messages = [];
      renderMessages();
    }
    // الباقي بعد أول رسم — الشاشات التانية تتحمّل لما تفتح
    setTimeout(function () {
      loadMemories();
      loadFiles();
      loadAgents();
      loadProviders();
    }, 500);
  }

  if ("serviceWorker" in navigator && navigator.serviceWorker.getRegistrations) {
    navigator.serviceWorker.getRegistrations().then(function (rs) {
      rs.forEach(function (r) { r.unregister().catch(function () {}); });
    }).catch(function () {});
  }

  function leaveApp() {
    state.user = null;
    state.settings = null;
    state.conversations = [];
    state.messages = [];
    state.memories = [];
    state.files = [];
    state.agents = [];
    state.conversationId = null;
    state.attach = null;
    $("bottom-nav").hidden = true;
    $("sheet-conversations").hidden = true;
    $("sheet-agents").hidden = true;
    $("attach-bar").hidden = true;
    showScreen("auth");
    setAuthMode("login");
  }

  async function boot() {
    var sessionRes = await sb.auth.getSession();
    var session = sessionRes.data.session;
    if (session && session.user) {
      state.user = session.user;
      await enterApp();
    } else {
      leaveApp();
    }
    sb.auth.onAuthStateChange(async function (event, s) {
      var u = s ? s.user : null;
      if (u && (!state.user || state.user.id !== u.id)) {
        state.user = u;
        await enterApp();
      } else if (!u && state.user) {
        leaveApp();
      }
    });
  }

  function autoGrow() {
    var el = $("input");
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }

  /* ---------------- wiring ---------------- */
  document.addEventListener("DOMContentLoaded", function () {
    Array.prototype.forEach.call(document.querySelectorAll("[data-auth-tab]"), function (b) {
      b.addEventListener("click", function () { setAuthMode(b.dataset.authTab); });
    });
    on("form-auth", "submit", submitAuth);
    on("composer", "submit", sendMessage);
    on("form-memory", "submit", addMemory);
    on("btn-save-key", "click", saveKey);
    on("btn-save-groq", "click", saveGroq);
    on("btn-save-openrouter", "click", saveOpenrouter);
    on("btn-save-cf", "click", saveCloudflare);
    on("btn-save-extra", "click", saveExtras);
    on("btn-check-models", "click", checkModels);
    on("btn-save-model", "click", saveModel);
    on("btn-save-name", "click", saveName);
    on("btn-logout", "click", logout);
    var newChatBtn = $("btn-new-chat");
    if (newChatBtn) newChatBtn.addEventListener("click", function () { createConversation(null); showScreen("chat"); });
    on("btn-conversations", "click", function () {
      renderConversations();
      $("sheet-conversations").hidden = false;
    });
    on("btn-agents", "click", function () {
      renderAgents();
      $("sheet-agents").hidden = false;
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-close-sheet]"), function (el) {
      el.addEventListener("click", function () { $("sheet-conversations").hidden = true; });
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-close-agents]"), function (el) {
      el.addEventListener("click", function () { $("sheet-agents").hidden = true; });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".nav-btn"), function (b) {
      b.addEventListener("click", function () { showScreen(b.dataset.screen); });
    });
    on("btn-pick-file", "click", function () { $("file-input").click(); });
    on("file-input", "change", function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (f) uploadFile(f);
    });
    on("btn-search", "click", toggleSearch);
    on("btn-image", "click", sendImage);
    on("btn-mic", "click", startMic);
    on("btn-attach", "click", function () {
      showScreen("files");
      toast("اختار ملف واضغط «استخدم»");
    });
    on("attach-clear", "click", clearAttach);
    on("input", "input", autoGrow);
    on("input", "keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    boot();
  });
})();
