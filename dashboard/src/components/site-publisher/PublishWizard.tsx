import { useState } from "react";
import Link from "next/link";
import { History, Rocket, RotateCcw } from "lucide-react";
import { useDensity } from "@/components/platform/Density";
import { serializeDeeplink } from "@/lib/deeplink";
import {
  detectFramework, presets, staticOutputs,
  type Framework, type PublisherApp, type PublisherCommand,
} from "@/lib/site-publisher/model";

export type PublisherProps = { app: PublisherApp; send: (command: PublisherCommand) => void };

/** Use selected filenames and dependency names in this tab. Never run scripts or send files. */
export async function inspectFiles(files: readonly File[]): Promise<Framework | null> {
  const names = files.map(file => file.name);
  const manifest = files.find(file => file.name === "package.json");
  if (!manifest || manifest.size > 512 * 1024) return detectFramework(names);
  try {
    const data = JSON.parse(await manifest.text());
    return detectFramework(names, [...Object.keys(data.dependencies ?? {}), ...Object.keys(data.devDependencies ?? {})]);
  } catch {
    return detectFramework(names);
  }
}

const descriptions: Record<Framework, string> = {
  nextjs: "Full-stack app",
  vite: "Interactive site",
  astro: "Business site or blog",
  static: "HTML landing page",
};

export function PublishWizard({ app, send }: PublisherProps) {
  const simple = useDensity().mode === "simple";
  const [framework, choose] = useState(app.suggestedFramework);
  const [folder, setFolder] = useState<string>(presets.static.output);
  const [detecting, setDetecting] = useState(false);
  const [hint, setHint] = useState("");
  const output = framework === "static" ? folder : framework ? presets[framework].output : "";

  return (
    <section className="sy-card space-y-4" aria-labelledby="publish-heading">
      <h2 id="publish-heading" className="text-lg font-semibold">{simple ? "Publish your site" : "Publish a release"}</h2>
      <p className="sy-muted">
        Choose the site type used by <strong className="wrap-anywhere">{app.name}</strong>.
        Publishing saves these build settings and starts a deployment.
      </p>
      <fieldset disabled={detecting} className="min-w-0">
        <legend className="sy-label">Site type</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {(Object.keys(presets) as Framework[]).map(key => (
            <label key={key} className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--color-border-control)] p-3 has-checked:border-[var(--color-brand)] has-checked:bg-[var(--color-brand-soft)]">
              <input type="radio" name="framework" value={key} className="mt-1 size-4 shrink-0 accent-[var(--color-brand-strong)]"
                checked={framework === key} onChange={() => { choose(key); setHint(""); }} />
              <span>
                <span className="block font-medium">{simple ? descriptions[key] : presets[key].label}</span>
                <span className="sy-muted text-xs">{simple ? presets[key].label : descriptions[key]}</span>
              </span>
            </label>
          ))}
        </div>
        <details className="mt-3">
          <summary className="cursor-pointer font-medium underline underline-offset-4">
            {simple ? "Unsure? Check your site files" : "Detect from local files"}
          </summary>
          <label className="mt-3 block">
            <span className="sy-muted">Choose package.json, a framework config or index.html. Files stay in your browser.</span>
            <input type="file" multiple className="sy-field mt-2 max-w-full" onChange={async event => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (!files.length) return;
              setDetecting(true);
              const result = await inspectFiles(files);
              choose(result);
              setHint(result ? `Detected ${presets[result].label}. Review the settings before publishing.` : "Could not detect a site type. Select one above.");
              setDetecting(false);
            }} />
          </label>
        </details>
      </fieldset>
      <p role="status" className="sy-muted">{detecting ? "Checking project files…" : hint}</p>
      {framework && <div className="grid gap-3 rounded-lg bg-[var(--color-surface)] p-3 sm:grid-cols-2">
        <div><span className="sy-label">Build</span><code>{presets[framework].build}</code></div>
        {framework === "static"
          ? <label><span className="sy-label">Output folder</span>
            <select className="sy-field" value={folder} onChange={event => setFolder(event.target.value)}>
              {staticOutputs.map(name => <option key={name}>{name}</option>)}
            </select>
          </label>
          : <div><span className="sy-label">Output folder</span><code>{output}</code></div>}
      </div>}
      {!app.canPublish && <p>Connect a source repository or upload your files in the workspace first.</p>}
      {app.busy && <p className="text-[var(--color-warn)]">Deployment in progress. Refresh here when it finishes.</p>}
      <div className="flex flex-wrap items-center gap-4">
        <button type="button" className="sy-primary" disabled={!app.canPublish || app.busy || detecting || !framework}
          onClick={() => framework && send({ action: "publish", appId: app.id, framework, output })}>
          <Rocket className="size-4" aria-hidden="true" /> Publish now
        </button>
        <Link className="underline underline-offset-4" href={`/?${serializeDeeplink("", app.id, "deploy")}`}>Source settings</Link>
      </div>
    </section>
  );
}

export function Releases({ app, send }: PublisherProps) {
  return (
    <section className="sy-card space-y-3" aria-labelledby="release-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold" id="release-heading">
          <History aria-hidden="true" className="size-5" /> Release snapshots
        </h2>
        <Link className="underline underline-offset-4" href={`/?${serializeDeeplink("", app.id, "deployments")}`}>Deployment history</Link>
      </div>
      {!app.releases.length && <p className="sy-muted">Completed builds will appear here.</p>}
      <ol className="divide-y divide-[var(--color-border-strong)]">
        {app.releases.map(release => {
          const date = new Date(release.createdAt).toLocaleString();
          return <li key={release.id} className="flex flex-wrap items-center gap-3 py-3">
            <div className="min-w-0 flex-1 basis-52 space-y-1">
              <time className="font-medium" dateTime={release.createdAt}>{date}</time>
              <p className="sy-muted wrap-anywhere">Release {release.id}</p>
              {release.commit && <code className="block text-xs">{release.commit}</code>}
              <p className="sy-muted wrap-anywhere">{release.diff}</p>
            </div>
            {release.current ? <span className="font-medium text-[var(--color-fg-muted)]">Latest completed build</span>
              : release.restorable ? <button type="button" className="sy-button" disabled={app.busy}
                aria-label={`Roll back to release ${release.id} from ${date}`} onClick={() => {
                  if (window.confirm(`Roll back ${app.name} to release ${release.id} from ${date}? This replaces the deployed code. Settings and data stay unchanged.`)) {
                    send({ action: "rollback", appId: app.id, releaseId: release.id });
                  }
                }}><RotateCcw className="size-4" aria-hidden="true" /> Roll back</button>
                : <span className="sy-muted">No saved image</span>}
          </li>;
        })}
      </ol>
    </section>
  );
}
