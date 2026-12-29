"use client";

import { useEffect } from "react";
import { api } from "./api";

/** "Every morning at eight" and "every night at three" are meant on the clock in front of the owner. Under Settings it can be changed. */
export function TellClock() {
  useEffect(() => {
    api("/api/agent/assistant", { body: { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } }).catch(() => {});
  }, []);
  return null;
}
