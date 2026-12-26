import { ChevronLeft, ChevronRight, ListTree, MoveRight } from "lucide-react";
import { Fragment, useState } from "react";
import { count, duration, percent } from "@/lib/flowprint/format";
import type { Journey, RouteGroup } from "@/lib/flowprint/types";
import styles from "./Flowprint.module.css";

const PAGE_SIZE = 4;

export function PathList({ routes, noun, total, targetMs, onInspect }: {
  routes: RouteGroup[];
  noun: string;
  total: number;
  targetMs: number;
  onInspect: (journeys: Journey[]) => void;
}) {
  const [start, setStart] = useState(0);
  const page = routes.slice(start, start + PAGE_SIZE);
  return (
    <section className={styles.card + " mt-5"} aria-label="Observed paths">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
        <h2 className={styles.heading}><ListTree size={18} className="text-violet" aria-hidden="true" /> Observed paths</h2>
        <div className="flex items-center gap-2 text-xs text-fg-muted">
          <span aria-live="polite" className="mr-1 tabular-nums">{count(start + 1)}–{count(start + page.length)} of {count(routes.length)}</span>
          <button className={styles.pager} aria-label="Previous paths" disabled={!start} onClick={() => setStart(start - PAGE_SIZE)}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button className={styles.pager} aria-label="Next paths" disabled={start + PAGE_SIZE >= routes.length} onClick={() => setStart(start + PAGE_SIZE)}>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className={styles.columns} aria-hidden="true">
        <span>Event sequence</span><span className="capitalize">{noun}</span><span>Median time</span><span>Within target</span>
      </div>
      {page.map(({ journeys, stages, median }, i) => {
        const n = journeys.length;
        const onTime = journeys.filter(({ duration }) => duration <= targetMs).length;
        return (
          <button type="button" className={styles.row} key={i} onClick={() => onInspect(journeys)} aria-haspopup="dialog">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] font-medium">
              {stages.map((stage, j) => (
                <Fragment key={j}>
                  {j > 0 && <MoveRight aria-hidden="true" size={14} className="text-fg-subtle" />}
                  <span className={styles.stage}>{stage}</span>
                </Fragment>
              ))}
            </span>
            <span className="inline-flex items-center gap-2">
              {count(n)} <span className={styles.mobile}>{noun}</span>
              <span className="text-xs text-fg-muted">{percent(n, total)}</span>
            </span>
            <span><span className={styles.mobile}>Median </span>{duration(median)}</span>
            <span className="inline-flex items-center gap-2">
              <span className="h-1.5 w-[45%] overflow-hidden rounded-full bg-border-strong max-md:hidden">
                <span className="block h-full rounded-full bg-teal" style={{ width: `${100 * onTime / n}%` }} />
              </span>
              {percent(onTime, n)} <span className={styles.mobile}>within target</span>
            </span>
            <ChevronRight size={16} aria-hidden="true" className="text-fg-muted max-md:hidden" />
          </button>
        );
      })}
    </section>
  );
}
