import "server-only";
import { redirect, unstable_rethrow } from "next/navigation";
import { CantLoad } from "@/agent/components/CantLoad";
import { currentAccount } from "../dokploy";
import { isOwner, lastKnownAfter } from "./owner";

/** Around a page that belongs to the owner. Other people of the server get their apps instead. `without`: what works while Dokploy doesn't answer. */
export async function OwnerOnly({ children, without }: { children: React.ReactNode; without?: React.ReactNode }) {
  let account;
  try {
    account = await currentAccount();
  } catch (error) {
    unstable_rethrow(error);
    if (without && await lastKnownAfter(error)) return without;
    return <CantLoad error={error} what="Could not check who you are." />;
  }
  if (!isOwner(account)) redirect("/agent/apps");
  return children;
}
