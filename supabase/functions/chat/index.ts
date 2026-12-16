// صاحبي — دالة الحافة: وسيط آمن بين الواجهة وGemini.
// المفتاح بيُقرأ من صف المستخدم في user_settings (RLS)، ومش بيوصل للواجهة أبدًا.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const PREFERRED = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash-lite",
  "gemini-1.5-flash",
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

async function pickModel(key: string): Promise<string | null> {
  try {
    const res = await fetch(`${GEMINI_BASE}/models?pageSize=100&key=${encodeURIComponent(key)}`);
    if (!res.ok) return null;
    const data = await res.json();
    const names: string[] = (data.models ?? [])
      .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
      .map((m: any) => String(m.name ?? "").replace(/^models\//, ""));
    if (!names.length) return null;
    for (const want of PREFERRED) {
      const hit = names.find((n) => n === want);
      if (hit) return hit;
    }
    const flash = names.find((n) => n.includes("flash") && !n.includes("thinking"));
    return flash ?? names[0];
  } catch {
    return null;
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
      .select("gemini_key, model")
      .eq("user_id", user.id)
      .maybeSingle();

    const key = (settings?.gemini_key ?? "").trim();
    if (!key) return json({ error: "no_key" }, 400);

    // ---------- فحص الموديلات ----------
    if (mode === "models") {
      const res = await fetch(`${GEMINI_BASE}/models?pageSize=100&key=${encodeURIComponent(key)}`);
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 300);
        return json({ error: res.status === 400 || res.status === 403 ? "bad_key" : "model_error", detail }, 502);
      }
      const data = await res.json();
      const available: string[] = (data.models ?? [])
        .filter((m: any) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m: any) => String(m.name ?? "").replace(/^models\//, ""));
      let chosen = "";
      for (const want of PREFERRED) {
        if (available.includes(want)) { chosen = want; break; }
      }
      if (!chosen) chosen = available.find((n) => n.includes("flash")) ?? available[0] ?? "";
      if (chosen) {
        await sb.from("user_settings").update({ model: chosen, updated_at: new Date().toISOString() }).eq("user_id", user.id);
      }
      return json({ model: chosen, available });
    }

    const conversationId = String(body.conversation_id ?? "");
    if (!conversationId) return json({ error: "no_conversation" }, 400);

    const { data: profile } = await sb.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
    const name = profile?.display_name ?? "";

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

      const model = (settings?.model ?? "").trim() || (await pickModel(key)) || PREFERRED[0];
      const prompt = [
        "استخرج من المحادثة التالية حقائق دائمة ومفيدة عن المستخدم فقط",
        "(اسمه، شغله، مدينته، تفضيلاته، أهدافه، مواعيده، قراراته).",
        "ممنوع: أي شيء مؤقت أو تافه أو مجرد سؤال عابر. ممنوع تكرار حقائق موجودة.",
        "ردّ بـ JSON فقط: مصفوفة نصوص عربية، بحد أقصى 3 عناصر، أو [] لو مفيش حاجة تستاهل.",
        "",
        transcript,
      ].join("\n");

      const res = await fetch(`${GEMINI_BASE}/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 512 },
        }),
      });
      if (!res.ok) return json({ saved: [], detail: (await res.text()).slice(0, 200) });

      const data = await res.json();
      const raw = (data?.candidates?.[0]?.content?.parts ?? [])
        .map((p: any) => (p.thought ? "" : p.text ?? ""))
        .join("")
        .trim();
      const cleaned = raw.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
      let facts: string[] = [];
      try {
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) facts = parsed.filter((f) => typeof f === "string" && f.trim()).slice(0, 3);
      } catch {
        facts = [];
      }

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

    const { data: memRows } = await sb
      .from("memories")
      .select("fact")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(30);

    const contents = (history ?? []).map((m: any) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
    if (!contents.length) return json({ error: "empty_conversation" }, 400);

    const sys = systemPrompt(name, (memRows ?? []).map((m: any) => String(m.fact)));

    const candidates: string[] = [];
    const stored = (settings?.model ?? "").trim();
    if (stored) candidates.push(stored);
    for (const m of PREFERRED) if (!candidates.includes(m)) candidates.push(m);
    const discovered = await pickModel(key);
    if (discovered && !candidates.includes(discovered)) candidates.push(discovered);

    let upstream: Response | null = null;
    let lastDetail = "";
    let lastStatus = 0;
    for (const model of candidates) {
      const res = await fetch(`${GEMINI_BASE}/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents,
          systemInstruction: { parts: [{ text: sys }] },
          generationConfig: { temperature: 0.85, maxOutputTokens: 2048 },
        }),
      });
      if (res.ok && res.body) { upstream = res; break; }
      lastStatus = res.status;
      lastDetail = (await res.text()).slice(0, 300);
      const retryable = res.status === 404 || (res.status === 400 && /model/i.test(lastDetail));
      if (!retryable) break;
    }

    if (!upstream) {
      const code = lastStatus === 400 || lastStatus === 403 ? "bad_key"
        : lastStatus === 429 ? "quota"
        : "model_error";
      return json({ error: code, detail: lastDetail }, 502);
    }

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stream = new ReadableStream({
      async start(controller) {
        let full = "";
        let buffer = "";
        try {
          const reader = upstream!.body!.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx: number;
            while ((idx = buffer.indexOf("\n")) >= 0) {
              const line = buffer.slice(0, idx).trim();
              buffer = buffer.slice(idx + 1);
              if (!line.startsWith("data:")) continue;
              const payload = line.slice(5).trim();
              if (!payload || payload === "[DONE]") continue;
              try {
                const parsed = JSON.parse(payload);
                const parts = parsed?.candidates?.[0]?.content?.parts ?? [];
                for (const part of parts) {
                  if (part.thought || !part.text) continue;
                  full += part.text;
                  controller.enqueue(encoder.encode(part.text));
                }
              } catch { /* تجاهل سطر غير مكتمل */ }
            }
          }
        } catch (err) {
          controller.enqueue(encoder.encode(`\n[انقطع الاتصال: ${String(err).slice(0, 120)}]`));
        }

        if (full.trim()) {
          await sb.from("messages").insert({
            conversation_id: conversationId,
            user_id: user.id,
            role: "assistant",
            content: full,
          });
          await sb.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId);
        }
        controller.close();
      },
    });

    return new Response(stream, {
      headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  } catch (err) {
    return json({ error: "server_error", detail: String(err).slice(0, 300) }, 500);
  }
});
