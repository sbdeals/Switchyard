import { callAction } from "@/agent/lib/action-call";
import { NOBODY_THERE } from "@/agent/lib/reach";
import type { LoginState } from "./actions";

/** If nobody answers, the form stays, and so does what was typed into it. */
export const stays = (action: (state: LoginState, form: FormData) => Promise<LoginState>) =>
  async (state: LoginState, form: FormData): Promise<LoginState> => {
    const answer = await callAction(() => action(state, form), () => {}, NOBODY_THERE);
    const typed = (name: string) => { const value = form.get(name); return typeof value === "string" ? value : undefined; };
    return "ok" in answer ? { error: answer.error, trust: state.trust, email: typed("email"), name: typed("name") } : answer;
  };
