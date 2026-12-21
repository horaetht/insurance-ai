// The sandbox supplies only urgency and stage codes. Never pass through text,
// case IDs, premiums or account data. Use an installed model only.
type Session = { prompt(input: string): Promise<string>; destroy(): void };
type LocalModel = { availability(): Promise<string>; create(): Promise<Session> };

export async function planBrief(codes: unknown, model?: LocalModel): Promise<string | null> {
  if (!model || typeof codes !== "string" || !/^(?:[OT][0123]){1,8}$/.test(codes)) return null;
  let session: Session | undefined;
  try {
    if (await model.availability() !== "available") return null;
    session = await model.create();
    const output = (await session.prompt(
      "Plan a private adviser checklist. Each pair is a task. O=overdue, T=today. " +
      "0=appointment, 1=needs interview, 2=open questions, 3=policy review. " +
      "Pick one preparation focus per task in input order: A=scheduling and availability, " +
      "B=gather missing information, C=verify documents. Return only one uppercase letter " +
      "per task, concatenated without spaces. Tasks: " + codes
    )).trim();
    return output.length === codes.length / 2 && /^[ABC]+$/.test(output) ? output : null;
  } catch {
    return null;
  } finally {
    session?.destroy();
  }
}

export function listenForBrief(frame: HTMLIFrameElement, dialog: HTMLDialogElement) {
  let active = true;
  let busy = false;
  async function receive(event: MessageEvent) {
    if (!dialog.open || !frame.contentWindow || event.source !== frame.contentWindow ||
        event.origin !== "null" || event.data?.type !== "demo-brief" || event.ports.length !== 1) return;
    const port = event.ports[0];
    if (busy) { port.postMessage(null); port.close(); return; }
    busy = true;
    try {
      const model = (window as Window & { LanguageModel?: LocalModel }).LanguageModel;
      const plan = await planBrief(event.data.codes, model);
      if (active && dialog.open) port.postMessage(plan);
    } catch {
      if (active) port.postMessage(null);
    } finally {
      port.close();
      busy = false;
    }
  }
  window.addEventListener("message", receive);
  return () => {
    active = false;
    window.removeEventListener("message", receive);
  };
}
