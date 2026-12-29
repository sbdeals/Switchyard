import "server-only";
import { redirect, unstable_rethrow } from "next/navigation";
import { CantLoad } from "@/agent/components/CantLoad";
import { currentAccount } from "../dokploy";
import { isOwner, lastKnownAfter } from "./owner";

/** Only the owner gets children. Members see their apps unless the page supplies a separate member view. */
export async function OwnerOnly({ children, without, member }: {
  children: React.ReactNode;
  without?: React.ReactNode;
  member?: React.ReactNode;
}) {
  let account;
  try {
    account = await currentAccount();
  } catch (error) {
    unstable_rethrow(error);
    if (without && await lastKnownAfter(error)) return without;
    return <CantLoad error={error} what="Could not check who you are." />;
  }
  if (isOwner(account)) return children;
  return member ?? redirect("/agent/apps");
}
