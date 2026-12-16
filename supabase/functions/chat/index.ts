// صاحبي — دالة الحافة: وسيط آمن بين الواجهة وGemini.
// المفتاح بيُقرأ من صف المستخدم في user_settings (RLS)، ومش بيوصل للواجهة أبدًا.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODELS = ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "openai/gpt-oss-20b"];
const PREFERRED = [
  "gemini-3.8-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3-flash",
  "gemini-2.5-flash",
  "gemini-2.0-flash",
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function systemPrompt(name: string, memories: string[]) {
  const lines = [
    "أنت «صاحبي»، مساعد شخصي ذكي بيتكلم مصري بسيط ومحترم.",
    "قواعد:",
    "- ردودك بالعربي المصري الواضح، مختصرة وعملية، من غير حشو.",
    "- متقولش إنك نموذج لغة أو تشرح تفاصيل تقنية عن نفسك.",
    "- لو السؤال مش واضح، اسأل سؤال توضيحي واحد قصير.",
    "- متخترعش معلومات؛ لو مش متأكد قول إنك مش متأكد.",
    "- استخدم اللي تعرفه عن المستخدم من الذاكرة لو مفيد، من غير ما تعلّق إنك بتقرأ ذاكرة.",
  ];
  if (name) lines.push(`- اسم المستخدم: ${name}. ناديه باسمه لما يكون مناسب.`);
  if (memories.length) {
    lines.push("حقائق محفوظة عن المستخدم:");
    for (const m of memories) lines.push(`- ${m}`);
  }
  return lines.join("\n");
}

function firstText(data: any) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts.map((p: any) => (p.thought ? "" : p.text ?? "")).join("");
}

async function listModels(key: string): Promise<string[]> {
  const res = await fetch(`${GEMINI_BASE}/models?pageSize=100&key=${encodeURIComponent(key)}`);
  if (!res.ok) return [];
  const data = await res.json();
  return (data.models ?? [])
    .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
    .map((m: any) => String(m.name ?? "").replace(/^models\//, ""));
}

function chooseModel(available: string[]): string {
  for (const want of PREFERRED) if (available.includes(want)) return want;
  const flash = available.filter((n) => n.includes("flash") && !n.includes("image") && !n.includes("thinking"));
  return flash.find((n) => /gemini-3/.test(n)) ?? flash[0] ?? available[0] ?? PREFERRED[0];
}

async function generate(
  key: string,
  model: string,
  contents: any[],
  sys: string,
  temperature: number,
  maxTokens: number,
): Promise<{ text?: string; err?: string }> {
  try {
    const res = await fetch(
      `${GEMINI_BASE}/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          systemInstruction: { parts: [{ text: sys }] },
          generationConfig: { temperature, maxOutputTokens: maxTokens },
        }),
        signal: AbortSignal.timeout(20000),
      },
    );
    if (!res.ok) return { err: `${model}: ${res.status} ${(await res.text()).slice(0, 200)}` };
    const data = await res.json();
    return { text: firstText(data) };
  } catch (e) {
    return { err: `${model}: ${String(e).slice(0, 120)}` };
  }
}

async function groqChat(
  key: string,
  model: string,
  messages: { role: string; content: string }[],
  temperature: number,
  maxTokens: number,
): Promise<{ text?: string; err?: string }> {
  try {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { err: `groq/${model}: ${res.status} ${(await res.text()).slice(0, 200)}` };
    const data = await res.json();
    return { text: String(data?.choices?.[0]?.message?.content ?? "") };
  } catch (e) {
    return { err: `groq/${model}: ${String(e).slice(0, 120)}` };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const sb = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
    );

    const { data: userData, error: userErr } = await sb.auth.getUser();
    const user = userData?.user;
    if (userErr || !user) return json({ error: "unauthorized" }, 401);

    const body = await req.json().catch(() => ({}));
    const mode = String(body.mode ?? "chat");

    const { data: settings } = await sb
      .from("user_settings")
      .select("gemini_key, groq_key, model")
      .eq("user_id", user.id)
      .maybeSingle();

    const key = (settings?.gemini_key ?? "").trim();
    if (!key) return json({ error: "no_key" }, 400);

    // ---------- فحص الموديلات ----------
    if (mode === "models") {
      const available = await listModels(key);
      if (!available.length) {
        const probe = await generate(key, PREFERRED[0], [{ role: "user", parts: [{ text: "hi" }] }], "أنت مساعد.", 0.1, 16);
        const bad = /40[13]|API key|permission/i.test(probe.err ?? "");
        return json({ error: bad ? "bad_key" : "model_error", detail: probe.err ?? "" }, 502);
      }
      const chosen = chooseModel(available);
      await sb.from("user_settings").update({ model: chosen, updated_at: new Date().toISOString() }).eq("user_id", user.id);
      return json({ model: chosen, available });
    }

    const conversationId = String(body.conversation_id ?? "");
    if (!conversationId) return json({ error: "no_conversation" }, 400);

    const { data: profile } = await sb.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
    const name = profile?.display_name ?? "";

    const { data: conv } = await sb
      .from("conversations")
      .select("agent_id, title")
      .eq("id", conversationId)
      .eq("user_id", user.id)
      .maybeSingle();

    let agentPrompt = "";
    if (conv?.agent_id) {
      const { data: agent } = await sb
        .from("agents")
        .select("name, system_prompt")
        .eq("id", conv.agent_id)
        .eq("user_id", user.id)
        .maybeSingle();
      if (agent?.system_prompt) agentPrompt = `أنت الآن في دور «${agent.name}».\n${agent.system_prompt}`;
    }

    // ---------- استخراج الذاكرة ----------
    if (mode === "extract") {
      const { data: recent } = await sb
        .from("messages")
        .select("role, content")
        .eq("conversation_id", conversationId)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(4);

      const transcript = (recent ?? [])
        .slice()
        .reverse()
        .map((m: any) => `${m.role === "user" ? "المستخدم" : "صاحبي"}: ${m.content}`)
        .join("\n");
      if (!transcript) return json({ saved: [] });

      const available = await listModels(key);
      const model = (settings?.model ?? "").trim() || chooseModel(available);
      const prompt = [
        "استخرج من المحادثة التالية حقائق دائمة ومفيدة عن المستخدم فقط",
        "(اسمه، شغله، مدينته، تفضيلاته، أهدافه، مواعيده، قراراته).",
        "ممنوع: أي شيء مؤقت أو تافه أو مجرد سؤال عابر.",
        "ردّ بـ JSON فقط: مصفوفة نصوص عربية، بحد أقصى 3 عناصر، أو [] لو مفيش حاجة تستاهل.",
        "",
        transcript,
      ].join("\n");

      const out = await generate(key, model, [{ role: "user", parts: [{ text: prompt }] }], "أنت تستخرج حقائق فقط وترد بـ JSON.", 0.2, 512);
      if (!out.text) return json({ saved: [] });

      const cleaned = out.text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
      let facts: string[] = [];
      try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) facts = parsed.filter((f) => typeof f === "string" && f.trim()).slice(0, 3);
      } catch { facts = []; }

      const saved: string[] = [];
      if (facts.length) {
        const { data: existing } = await sb.from("memories").select("fact").eq("user_id", user.id).limit(200);
        const known = new Set((existing ?? []).map((m: any) => String(m.fact).trim().toLowerCase()));
        for (const fact of facts) {
          const clean = fact.trim().slice(0, 300);
          if (!clean || known.has(clean.toLowerCase())) continue;
          const ins = await sb.from("memories").insert({ user_id: user.id, fact: clean });
          if (!ins.error) { saved.push(clean); known.add(clean.toLowerCase()); }
        }
      }
      return json({ saved });
    }

    // ---------- المحادثة ----------
    const { data: history } = await sb
      .from("messages")
      .select("role, content")
      .eq("conversation_id", conversationId)
      .eq("user_id", user.id)
      .order("created_at", { ascending: true })
      .limit(40);

    const contents: any[] = (history ?? []).map((m: any) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

    // Gemini بيرفض أي طلب آخره دور موديل: نشيل الأدوار الأخيرة ونضيف رسالة المستخدم الجديدة
    while (contents.length && contents[contents.length - 1].role === "model") contents.pop();
    const incoming = String(body.message ?? "").trim();
    if (incoming) contents.push({ role: "user", parts: [{ text: incoming }] });
    if (!contents.length) return json({ error: "empty_conversation" }, 400);

    const { data: memRows } = await sb
      .from("memories")
      .select("fact")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(30);

    const sysBase = systemPrompt(name, (memRows ?? []).map((m: any) => String(m.fact)));
    const sys = agentPrompt ? `${sysBase}\n\n${agentPrompt}` : sysBase;

    const available = await listModels(key);
    const candidates: string[] = [];
    const stored = (settings?.model ?? "").trim();
    if (stored) candidates.push(stored);
    if (available.length) candidates.push(chooseModel(available));
    for (const m of PREFERRED) if (!candidates.includes(m)) candidates.push(m);

    const groqKey = (settings?.groq_key ?? "").trim();
    const errors: string[] = [];
    let text = "";
    let used = "";

    console.log("[chat] start", JSON.stringify({ uid: user.id, conv: conversationId, hist: (history ?? []).length, mems: (memRows ?? []).length, cands: candidates.slice(0, 4) }));
    const t0 = Date.now();

    // 1) جوجل
    for (const model of candidates.slice(0, 3)) {
      const out = await generate(key, model, contents, sys, 0.85, 2048);
      console.log("[chat] model", model, "ms", Date.now() - t0, out.text ? "ok" : (out.err ?? "").slice(0, 160));
      if (out.text && out.text.trim()) { text = out.text; used = `google/${model}`; break; }
      errors.push(out.err ?? model);
      if (/40[13]|API key|permission/i.test(out.err ?? "")) break;
    }

    // 2) Groq كبديل تلقائي
    if (!text.trim() && groqKey) {
      const msgs = [
        { role: "system", content: sys },
        ...contents.map((c: any) => ({
          role: c.role === "model" ? "assistant" : "user",
          content: (c.parts ?? []).map((x: any) => x.text ?? "").join("\n"),
        })),
      ];
      for (const gm of GROQ_MODELS) {
        const out = await groqChat(groqKey, gm, msgs, 0.85, 2048);
        if (out.text && out.text.trim()) { text = out.text; used = `groq/${gm}`; break; }
        errors.push(out.err ?? gm);
        if (/401|403|invalid api key/i.test(out.err ?? "")) break;
      }
    }

    console.log("[chat] done", used, "ms", Date.now() - t0, "len", text.length);

    // 3) رد عربي واضح للمستخدم بدل رسالة تقنية
    if (!text.trim()) {
      const quota = /429|quota|RESOURCE_EXHAUSTED|rate limit/i.test(errors.join(" "));
      text = quota
        ? "الخدمة مشغولة دلوقتي (الحصة اليومية خلصت على المزودين المتاحين). جرّب تاني بعد شوية، أو ضيف مفتاح Groq من الإعدادات كبديل."
        : "مش قادر أوصل للموديل دلوقتي. اتأكد من المفاتيح في الإعدادات وجرّب تاني.";
      used = "fallback";
    }

    await sb.from("messages").insert({
      conversation_id: conversationId,
      user_id: user.id,
      role: "assistant",
      content: text,
    });
    await sb.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId);

    return new Response(text, {
      headers: {
        ...CORS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Sahabi-Provider": used,
      },
    });
  } catch (err) {
    return json({ error: "server_error", detail: String(err).slice(0, 300) }, 500);
  }
});
