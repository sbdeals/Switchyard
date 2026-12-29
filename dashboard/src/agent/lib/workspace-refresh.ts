type Refresh = (volumes: boolean) => Promise<boolean>;
let refresh: Refresh | null = null;

/** The open workspace offers its refresh here. The result takes it back. */
export function offerWorkspaceRefresh(offered: Refresh): () => void {
  refresh = offered;
  return () => { if (refresh === offered) refresh = null; };
}

/**
 * Fetches the current state after a change; false if that failed. Don't reload the page for this
 * (`revalidatePath` in an action, `router.refresh()`): when the address changes during such a
 * reload, for example because of a click on another tab, Next.js can leave the page frozen.
 */
export async function refreshWorkspace({ volumes = false } = {}): Promise<boolean> {
  return refresh ? refresh(volumes) : false;
}
