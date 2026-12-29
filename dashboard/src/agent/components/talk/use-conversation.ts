"use client";

import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { Approval, ConversationSource, LiveEvent } from "@/agent/lib/core/types";
import { api, ApiProblem, problemText } from "@/agent/components/shell/api";
import { useLive } from "@/agent/components/shell/live";
import { applyNews, caughtUp, further, pendingApproval, reloaded, withApproval, type Shown } from "./conversation-state";

/** GET /api/agent/conversations/:id, and the answer to sending something. */
export type Loaded = Shown;

/** One conversation, kept up to date. `id` null: one that has not begun yet. */
export function useConversation(id: string | null, initial: Loaded | null, onStarted: (id: string) => void) {
  const [loaded, setLoaded] = useState<Loaded | null>(initial);
  // News can come faster than the page is drawn, and each one is about what the one before has left.
  const latest = useRef(initial);
  const put = useCallback((change: (shown: Loaded | null) => Loaded | null) => setLoaded((latest.current = change(latest.current))), []);
  const [sending, setSending] = useState<{ text: string; from: string | null; arrival: Promise<Loaded> } | null>(null);
  const [goingBack, setGoingBack] = useState(false);
  const [problem, setProblem] = useState("");
  const [about, setAbout] = useState(id);
  if (about !== id) { setAbout(id); setProblem(""); }
  const current = loaded && loaded.conversation.id === id ? loaded : null;
  // Something can arrive when another conversation is open already.
  const wanted = useRef(id);
  useEffect(() => { wanted.current = id; }, [id]);

  // For everything that is on its way to the page: what happened since it was asked for.
  const travelling = useRef(new Set<LiveEvent[]>());
  const fetched = useCallback(async (ask: () => Promise<Loaded>): Promise<Loaded> => {
    const news: LiveEvent[] = [];
    travelling.current.add(news);
    try {
      return caughtUp(await ask(), news);
    } finally {
      travelling.current.delete(news);
    }
  }, []);

  const show = useCallback((next: Loaded) => put((shown) => shown?.conversation.id === next.conversation.id ? reloaded(shown, next) : next), [put]);
  const loading = useRef<{ which: string } | null>(null);
  /** One at a time. `afresh`: the one on its way may have begun before the line was cut. */
  const load = useCallback(async (which: string, afresh = false) => {
    if (loading.current?.which === which && !afresh) return;
    const mine = (loading.current = { which });
    const counts = () => loading.current === mine && wanted.current === which;
    try {
      const next = await fetched(() => api<Loaded>(`/api/agent/conversations/${which}`));
      if (counts()) { show(next); setProblem(""); }
    } catch (error) {
      if (counts()) setProblem(problemText(error));
    } finally {
      if (loading.current === mine) loading.current = null;
    }
  }, [fetched, show]);

  const first = current?.messages[0]?.id;
  /** What was said before the first message that the page shows. */
  const goBack = useCallback(async () => {
    if (!id || !first) return;
    setGoingBack(true);
    try {
      const back = await api<Loaded>(`/api/agent/conversations/${id}?${new URLSearchParams({ before: first })}`);
      put((shown) => shown?.conversation.id === id ? further(shown, back) : shown);
    } catch (error) {
      if (wanted.current === id) setProblem(problemText(error));
    } finally {
      setGoingBack(false);
    }
  }, [id, first, put]);

  const loadedId = loaded?.conversation.id ?? null;
  // Back from Activity can bring back a page from before somebody answered an OK.
  const pending = current?.approvals.some(pendingApproval);
  const isLoaded = useEffectEvent((which: string) => loadedId === which && !pending);
  useEffect(() => {
    if (!id || isLoaded(id)) return;
    const timer = setTimeout(() => void load(id));
    return () => clearTimeout(timer);
  }, [id, load]);

  useLive((event) => {
    for (const news of travelling.current) news.push(event);
    const shown = latest.current;
    if (!id || shown?.conversation.id !== id) return;
    const next = applyNews(shown, event);
    if (next) put(() => next);
    else void load(id);
  }, () => { setProblem(""); if (id) void load(id, true); }, () => {
    // Either an answer or its approval may have finished while the page was being built.
    if (id && (loading.current || pending || current?.messages.at(-1)?.status === "streaming")) void load(id, true);
  });

  // It can have arrived all the same. Under the same name it is the same question when the owner sends it again.
  const unheard = useRef<{ text: string; from: string | null; name: string } | null>(null);
  /** `anew`: the same words, but as another question. */
  const send = useCallback(async (text: string, source: ConversationSource = "chat", anew = false): Promise<boolean> => {
    const before = unheard.current;
    const name = !anew && before?.text === text && before.from === id ? before.name : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    unheard.current = { text, from: id, name };
    const newest = latest.current?.messages.at(-1)?.id ?? "";
    const mine = { text, from: id, arrival: fetched(() => api<Loaded>("/api/agent/conversations/send", { body: { conversationId: id, text, source, name } })) };
    setSending(mine);
    setProblem("");
    try {
      const next = await mine.arrival;
      unheard.current = null;
      // Whoever opened another conversation meanwhile stays there.
      if (wanted.current === id) {
        wanted.current = next.conversation.id;
        show(next);
        if (next.conversation.id !== id) onStarted(next.conversation.id);
      }
      return true;
    } catch (error) {
      // The news that it is there came another way.
      if (error instanceof ApiProblem && error.unanswered && latest.current?.messages.some((one) => one.role === "owner" && one.content === text && one.id > newest)) {
        unheard.current = null;
        return true;
      }
      if (wanted.current === id) setProblem(problemText(error));
      return false;
    } finally {
      setSending((now) => (now === mine ? null : now));
    }
  }, [id, fetched, onStarted, show]);

  /** Without a name everything stops: the answer and all helpers. */
  const stop = useCallback(async (helper?: string) => {
    if (!id) return;
    const tell = () => api(`/api/agent/conversations/${id}/stop`, { body: { helper } });
    // A question that is still on its way was asked before this click, and could arrive after it, also without anybody hearing that.
    const late = !helper && sending?.from === id ? sending.arrival.then(tell, tell) : null;
    await Promise.all([tell(), late]).then(() => setProblem(""), (error) => setProblem(problemText(error)));
  }, [id, sending]);

  const changeApproval = useCallback((approval: Approval) => put((shown) => shown && withApproval(shown, approval)), [put]);

  return {
    conversation: current?.conversation ?? null,
    messages: current?.messages ?? [],
    earlier: current?.earlier ?? false,
    goBack, goingBack,
    approvals: current?.approvals ?? [],
    /** What was just sent from here and is not in the list yet. */
    sending: sending?.from === id ? sending.text : null,
    loading: id !== null && !current && !problem,
    problem,
    send, stop, changeApproval,
  };
}
