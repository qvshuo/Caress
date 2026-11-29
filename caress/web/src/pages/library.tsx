import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Empty } from "@/components/ui/empty";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Select } from "@/components/form-controls";
import {
  Pagination,
  SearchInput,
  SelectionCheckbox,
  rowNavigation,
} from "@/components/list-controls";
import { api } from "@/lib/api";
import type {
  Action,
  Batch,
  Source,
  Work,
  LibraryPreferences,
  WorkNeighbor,
} from "@/lib/types";
import { statusFilters, actions } from "@/lib/labels";
import { RefreshButton } from "@/components/refresh-button";
import { Status } from "@/components/status";

type LibraryLoadState =
  | { kind: "unconfigured" }
  | { kind: "loading"; rows: Work[]; total: number }
  | { kind: "error"; error: string }
  | { kind: "ready"; rows: Work[]; total: number };

type LibraryLoadEvent =
  | { type: "UNCONFIGURED" }
  | { type: "LOAD_START" }
  | { type: "LOAD_SUCCEEDED"; rows: Work[]; total: number }
  | { type: "LOAD_FAILED"; error: string };

function libraryLoadReducer(
  state: LibraryLoadState,
  event: LibraryLoadEvent,
): LibraryLoadState {
  switch (event.type) {
    case "UNCONFIGURED":
      return { kind: "unconfigured" };
    case "LOAD_START":
      if (state.kind === "ready" || state.kind === "loading")
        return { kind: "loading", rows: state.rows, total: state.total };
      return { kind: "loading", rows: [], total: 0 };
    case "LOAD_SUCCEEDED":
      return { kind: "ready", rows: event.rows, total: event.total };
    case "LOAD_FAILED":
      return { kind: "error", error: event.error };
  }
}

export function Library({
  state,
  setState,
  setOrder,
  revision,
  configured,
  batch,
  start,
  run,
  open,
  refresh,
  progress,
  submitting,
}: {
  state: LibraryPreferences;
  setState: Dispatch<SetStateAction<LibraryPreferences>>;
  setOrder: (order: WorkNeighbor[]) => void;
  revision: number;
  configured: boolean;
  batch: Batch | null;
  start: (ids: string[], action: Action, source?: Source) => Promise<boolean>;
  run: (fn: () => Promise<unknown>) => void;
  open: (id: string) => void;
  refresh: () => void;
  progress: ReactNode;
  submitting: boolean;
}) {
  const { query, filter, page, pageSize } = state;
  const [load, dispatchLoad] = useReducer(
    libraryLoadReducer,
    configured ? { kind: "loading", rows: [], total: 0 } : { kind: "unconfigured" },
  );
  const [selected, setSelected] = useState<Set<string>>(new Set()),
    [action, setAction] = useState<Action>("scrape");
  const requestedRevision = useRef<number | null>(null);
  const selectionAnchor = useRef<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setSelected(new Set());
    selectionAnchor.current = null;
    if (!configured) {
      requestedRevision.current = null;
      setOrder([]);
      dispatchLoad({ type: "UNCONFIGURED" });
      return () => controller.abort();
    }
    if (!query) dispatchLoad({ type: "LOAD_START" });
    const timer = setTimeout(
      () => {
        dispatchLoad({ type: "LOAD_START" });
        const refresh = requestedRevision.current !== revision;
        void api<{ items: Work[]; total: number; order: WorkNeighbor[] }>(
          `works?${new URLSearchParams({ q: query, status: filter, offset: String((page - 1) * pageSize), limit: String(pageSize), refresh: String(refresh) })}`,
          "GET",
          undefined,
          controller.signal,
        )
          .then((result) => {
            if (controller.signal.aborted) return;
            requestedRevision.current = revision;
            setOrder(result.order || []);
            dispatchLoad({
              type: "LOAD_SUCCEEDED",
              rows: result.items,
              total: result.total,
            });
            const pages = Math.max(1, Math.ceil(result.total / pageSize));
            if (page > pages) setState((s) => ({ ...s, page: pages }));
          })
          .catch((e: Error) => {
            if (!controller.signal.aborted)
              dispatchLoad({ type: "LOAD_FAILED", error: e.message });
          });
      },
      query ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [configured, query, filter, page, pageSize, revision, setState, setOrder]);
  if (!configured || load.kind === "unconfigured") {
    return <Empty>请先连接 Emby 并选择媒体库</Empty>;
  }
  const rows = load.kind === "ready" || load.kind === "loading" ? load.rows : [];
  const total = load.kind === "ready" || load.kind === "loading" ? load.total : 0;
  const loading = load.kind === "loading";
  const error = load.kind === "error" ? load.error : "";
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const results = new Map(
    batch?.status === "running" ? batch.items.map((item) => [item.id, item]) : [],
  );
  function select(ids: string[], checked: boolean) {
    setSelected((old) => {
      const next = new Set(old);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }
  const usable = rows
    .filter((w) => w.status !== "unsupported")
    .map((w) => w.id);
  function selectRow(id: string, checked: boolean, shift: boolean) {
    const anchor = selectionAnchor.current;
    if (shift && anchor !== null) {
      const first = usable.indexOf(anchor);
      const last = usable.indexOf(id);
      if (first >= 0 && last >= 0) {
        select(usable.slice(Math.min(first, last), Math.max(first, last) + 1), true);
        return;
      }
    }
    selectionAnchor.current = id;
    select([id], checked);
  }
  const checkbox = (w: Work) => (
    <SelectionCheckbox
      ids={w.status === "unsupported" ? [] : [w.id]}
      selected={selected}
      onChange={(_, checked, shift) => selectRow(w.id, checked, shift)}
      label={`选择 ${w.code || w.title}`}
    />
  );
  const selection = (
    <SelectionCheckbox
      ids={usable}
      selected={selected}
      onChange={(ids, checked) => {
        selectionAnchor.current = null;
        select(ids, checked);
      }}
      label="选择本页"
    />
  );
  const mediaLabel = (w: Work) =>
    [
      w.media.some((m) => m.subtitles) ? "字幕" : "",
      w.media.some((m) => m.uncensored) ? "无码破解" : "",
      w.media.some((m) => m.part) ? "分集" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div className="space-y-4">
      <div className="flex min-h-9 flex-wrap items-center gap-2">
        <p className="text-base tabular-nums">
          {total} 部作品
          {selected.size > 0 && (
            <span className="text-sm text-muted-foreground"> · 选中 {selected.size}</span>
          )}
        </p>
        <RefreshButton
          onClick={refresh}
          disabled={!configured}
          pending={loading}
          label="刷新作品列表"
        />
      </div>
      {progress}
      <div className="flex flex-wrap items-center gap-2">
        <Select
          label="处理方式"
          value={action}
          onChange={(value) => setAction(value as Action)}
          options={actions}
        />
        <Button
          disabled={submitting || !selected.size}
          onClick={() => run(async () => {
            const ids = [...selected];
            if (await start(ids, action)) {
              if (selectionAnchor.current !== null && ids.includes(selectionAnchor.current))
                selectionAnchor.current = null;
              select(ids, false);
            }
          })}
        >
          开始处理
        </Button>
        {!!selected.size && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              selectionAnchor.current = null;
              setSelected(new Set());
            }}
          >
            清除选择
          </Button>
        )}
      </div>
      <div className="overflow-hidden rounded-lg border">
        <div className="flex flex-wrap items-center gap-2 border-b p-3 sm:gap-3">
          <SearchInput
            value={query}
            onChange={(query) => setState((s) => ({ ...s, query, page: 1 }))}
          />
          <div className="ml-auto flex items-center gap-3">
            <Select
              label="筛选状态"
              value={filter}
              onChange={(filter) =>
                setState((s) => ({ ...s, filter, page: 1 }))
              }
              options={statusFilters}
            />
          </div>
        </div>
        {error ? (
          <Alert role="alert" className="m-4 w-auto">
            <p>{error}</p>
            <Button variant="outline" onClick={refresh}>
              重试
            </Button>
          </Alert>
        ) : loading && !rows.length ? (
          <Empty>正在加载…</Empty>
        ) : !rows.length ? (
          <Empty>{query.trim() || filter ? "没有符合条件的作品" : "媒体库中没有作品"}</Empty>
        ) : (
          <Table className="min-w-[760px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-12 pl-4">{selection}</TableHead>
                <TableHead className="w-36">番号</TableHead>
                <TableHead>标题</TableHead>
                <TableHead className="w-44">演员</TableHead>
                <TableHead className="w-36">版本</TableHead>
                <TableHead className="w-24">状态</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((w) => {
                const current = results.get(w.id);
                const status = batch?.status === "running" && batch.current.includes(w.id)
                  ? "running"
                  : current?.status === "success"
                    ? "success"
                    : current?.status === "failed"
                      ? "failed"
                      : w.status;
                const error = status === "failed"
                  ? current?.error ?? w.error
                  : status === "rescrape_failed" || status === "unsupported" || status === "cancelled"
                    ? w.error
                    : undefined;
                const actors = w.people
                  .filter((p) => p.type === "Actor")
                  .map((p) => p.name)
                  .join("、");
                return (
                  <TableRow
                    key={w.id}
                    aria-label={`查看 ${w.code || w.title}`}
                    {...rowNavigation(() => open(w.id))}
                  >
                    <TableCell className="pl-4">{checkbox(w)}</TableCell>
                    <TableCell className="font-medium">
                      <span
                        className="block truncate"
                        title={w.code || w.media[0]?.filename}
                      >
                        {w.code || w.media[0]?.filename || "无法识别番号"}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="block truncate" title={w.title}>
                        {w.title}
                      </span>
                    </TableCell>
                    <TableCell>
                      <span className="block truncate" title={actors}>
                        {actors}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {mediaLabel(w)}
                    </TableCell>
                    <TableCell>
                      <Status status={status} title={error || undefined} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        <Pagination
          page={Math.min(page, pages)}
          pages={pages}
          pageSize={pageSize}
          onChange={(page) => setState((s) => ({ ...s, page }))}
          onPageSizeChange={(pageSize) =>
            setState((s) => ({ ...s, pageSize, page: 1 }))
          }
        />
      </div>
    </div>
  );
}
