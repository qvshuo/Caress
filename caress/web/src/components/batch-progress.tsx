import { useState } from "react";
import { Button } from "@/components/ui/button";
import { actions, sourceLabels } from "@/lib/labels";
import type { Batch, BatchItem, WorkNeighbor } from "@/lib/types";

function itemErrorText(item: BatchItem): string | null | undefined {
  if (!item.error) return item.error;
  if (item.status !== "cancelled") return item.error;
  return item.error.replace(/^已取消[，；]\s*/, "");
}

function itemStatusPrefix(item: BatchItem, interrupted: boolean): string {
  if (item.status === "skipped") return "跳过";
  if (item.status === "cancelled") return interrupted ? "已中断" : "已取消";
  return "失败";
}

export function BatchProgress({
  batch,
  order,
  cancel,
  stopping,
  submitting,
  offline,
}: {
  batch: Batch;
  order: WorkNeighbor[];
  cancel: () => void;
  stopping: boolean;
  submitting: boolean;
  offline: boolean;
}) {
  const busy = batch.status === "running";
  const [detailsOpen, setDetailsOpen] = useState(false);
  const isStopping = stopping || Boolean(busy && batch.cancelling);
  const done = batch.items.filter(
    (i) => !["pending", "running"].includes(i.status),
  ).length;
  const mixed = new Set(
    batch.items.map((item) => `${item.action}:${item.source ?? ""}`),
  ).size > 1;
  const labels = new Map(order.map((work) => [work.id, work.label]));
  const label = (item: BatchItem) => {
    const code =
      item.code ||
      labels.get(item.id) ||
      item.id;
    return [
      code,
      mixed && item.action === "force" ? actions.force : "",
      mixed && item.source ? sourceLabels[item.source] : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const current = batch.items.filter((i) => i.status === "running");
  const waiting = batch.items.filter((i) => i.status === "pending");
  const details = batch.items.filter(
    (i) => i.error || i.warnings?.length || i.note,
  );
  const failed = batch.items.filter((item) => item.status === "failed").length;
  const cancelled = batch.items.filter((i) => i.status === "cancelled").length;
  const interrupted = batch.status === "interrupted";
  const heading = busy
    ? `处理中 · ${done}/${batch.items.length}`
    : batch.status === "cancelled"
      ? "已取消"
      : interrupted
        ? "已中断"
        : batch.status === "failed" || failed > 0
          ? "处理结束"
          : "已完成";
  const counts: [number, string][] = busy
    ? [[failed, "失败"]]
    : [
        [batch.items.filter((item) => item.status === "success").length, "成功"],
        [failed, "失败"],
        [batch.items.filter((item) => item.status === "skipped").length, "跳过"],
        [cancelled, interrupted ? "中断" : "取消"],
      ];
  const summary = [
    heading,
    ...counts.filter(([count]) => count).map(([count, label]) => `${count} ${label}`),
  ].join(" · ");
  return (
    <section aria-label="当前批次" className="space-y-2 rounded-lg border p-3 text-sm">
      <div className="flex items-start justify-between gap-3">
        <p className="tabular-nums font-medium">
          {summary}
        </p>
        {busy && (
          <Button size="sm" variant="outline" onClick={cancel} disabled={isStopping || submitting}>
            {isStopping ? "正在停止…" : "取消"}
          </Button>
        )}
      </div>
      {isStopping && batch.items.some((item) => item.status === "running" && item.writing) && (
        <p className="text-muted-foreground">当前写入完成后停止</p>
      )}
      <p className={submitting ? "text-muted-foreground" : "sr-only"} role="status">
        {submitting ? "正在提交…" : isStopping ? "正在停止批次" : busy ? "批次正在处理" : heading}
      </p>
      {busy && (
        <progress
          className="batch-meter block h-1.5 w-full"
          max={batch.items.length || 1}
          value={done}
          aria-label="批次进度"
        />
      )}
      {busy && offline && (
        <p role="status" className="text-muted-foreground">无法更新任务进度</p>
      )}
      {busy && !isStopping && current.some((item) => item.writing) && (
        <p className="text-muted-foreground">正在写回 Emby</p>
      )}
      {current.length > 0 && (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground">
          当前：{current.map(label).join(" ")}
        </p>
      )}
      {waiting.length > 0 && (
        <p className="line-clamp-2 wrap-anywhere text-muted-foreground">
          等待：{waiting.length === 1 ? label(waiting[0]!) : `${waiting.length} 项`}
        </p>
      )}
      {(batch.error || details.length > 0) && (
        <details onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
          <summary className="w-fit cursor-pointer text-muted-foreground">
            详情
          </summary>
          {batch.error && (
            <p role="alert" className="mt-2 text-destructive">
              {batch.error}
            </p>
          )}
          <ul className="mt-2 max-h-[min(24rem,55dvh)] space-y-2 overflow-auto wrap-anywhere">
            {(detailsOpen || !busy) && details.map((item, index) => {
              const error = itemErrorText(item);

              return (
                <li key={`${item.id}-${index}`}>
                  {label(item)}：
                  {error && (
                    <span>
                      {itemStatusPrefix(item, interrupted)} · {error}
                    </span>
                  )}
                  {item.note && <span>跳过 · {item.note}</span>}
                  {Array.from(new Set(item.warnings), (message) => (
                    <p key={message} className="text-muted-foreground">
                      警告 · {message}
                    </p>
                  ))}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
