import {
  useEffect,
  useLayoutEffect,
  type RefObject,
  useReducer,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Button, ButtonLink } from "@/components/ui/button";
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
import { statusFilters, versionFilters, actions } from "@/lib/labels";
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
  batchLimit,
  batch,
  start,
  run,
  open,
  returnTo,
  refresh,
  submitting,
}: {
  state: LibraryPreferences;
  setState: Dispatch<SetStateAction<LibraryPreferences>>;
  setOrder: (order: WorkNeighbor[]) => void;
  revision: number;
  configured: boolean;
  batchLimit: number;
  batch: Batch | null;
  start: (ids: string[], action: Action, source?: Source) => Promise<boolean>;
  run: (fn: () => Promise<unknown>) => void;
  open: (id: string) => void;
  returnTo: RefObject<{ id: string; top: number | null } | null>;
  refresh: () => void;
  submitting: boolean;
}) {
  const { query, filter, version, page, pageSize } = state;
  const [load, dispatchLoad] = useReducer(
    libraryLoadReducer,
    configured ? { kind: "loading", rows: [], total: 0 } : { kind: "unconfigured" },
  );
  const [selected, setSelected] = useState<Set<string>>(new Set()),
    [action, setAction] = useState<Action>("scrape");
  const requestedRevision = useRef<number | null>(null);
  const selectionAnchor = useRef<string | null>(null);
  useEffect(() => {
    setSelected(new Set());
    selectionAnchor.current = null;
  }, [configured, query, filter, version, page, pageSize]);
  useEffect(() => {
    const controller = new AbortController();
    if (!configured) {
      requestedRevision.current = null;
      setOrder([]);
      dispatchLoad({ type: "UNCONFIGURED" });
      return () => controller.abort();
    }
    dispatchLoad({ type: "LOAD_START" });
    const timer = setTimeout(
      () => {
        const refresh = requestedRevision.current !== revision;
        void api<{ items: Work[]; total: number; order: WorkNeighbor[] }>(
          `works?${new URLSearchParams({ q: query, status: filter, version, offset: String((page - 1) * pageSize), limit: String(pageSize), refresh: String(refresh) })}`,
          "GET",
          undefined,
          controller.signal,
        )
          .then((result) => {
            if (controller.signal.aborted) return;
            requestedRevision.current = revision;
            setSelected((previous) => {
              if (!previous.size) return previous;
              const valid = new Set(result.items.filter((item) => item.status !== "unsupported").map((item) => item.id));
              const retained = new Set([...previous].filter((id) => valid.has(id)));
              return retained.size === previous.size ? previous : retained;
            });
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
  }, [configured, query, filter, version, page, pageSize, revision, setState, setOrder]);
  const table = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = returnTo.current;
    if (!target || (load.kind !== "ready" && load.kind !== "error")) return;
    returnTo.current = null;
    const link = table.current?.querySelector<HTMLAnchorElement>(
      `a[data-work-id="${CSS.escape(target.id)}"]`,
    );
    (link ?? document.getElementById("page-title"))?.focus({ preventScroll: true });
    if (link && target.top !== null) window.scrollTo(0, target.top);
    else if (link) link.scrollIntoView({ block: "nearest" });
    else window.scrollTo(0, 0);
  }, [load.kind, returnTo]);
  if (!configured || load.kind === "unconfigured") {
    return (
      <Empty>
        <p>请先连接 Emby 并选择媒体库</p>
        <ButtonLink href="#settings">前往设置</ButtonLink>
      </Empty>
    );
  }
  const rows = load.kind === "ready" || load.kind === "loading" ? load.rows : [];
  const total = load.kind === "ready" || load.kind === "loading" ? load.total : 0;
  const loading = load.kind === "loading";
  const overLimit = selected.size > batchLimit;
  const error = load.kind === "error" ? load.error : "";
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const results = new Map(
    batch?.status === "running"
      ? batch.items
        .filter((item) => item.status === "success" || item.status === "failed")
        .map((item) => [item.id, item])
      : [],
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
  const usable = (loading ? [] : rows)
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
      ids={loading || w.status === "unsupported" ? [] : [w.id]}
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
      w.media.some((m) => m.ai_uncensored) ? "AI 破解" : "",
      w.media.some((m) => m.part) ? "分集" : "",
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <div className="space-y-4">
      <div ref={table} className="work-list overflow-hidden rounded-lg border" aria-busy={loading}>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-3 pt-3">
          <div className="flex min-h-9 flex-wrap items-center gap-2">
            <p className="text-base tabular-nums" role="status">
              {error ? "作品列表不可用" : loading && !rows.length ? "正在读取作品" : `${total} 部作品`}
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
          <div className="flex flex-wrap items-center gap-2">
            <Select
              label="处理方式"
              value={action}
              onChange={(value) => setAction(value as Action)}
              options={actions}
            />
            <Button
              disabled={submitting || loading || !selected.size || overLimit}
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
        </div>
        {overLimit && (
          <p role="status" className="px-3 pt-2 text-sm text-destructive">
            最多处理 {batchLimit} 部，请减少选择。
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 border-b p-3 sm:gap-3">
          <SearchInput
            value={query}
            onChange={(query) => setState((s) => ({ ...s, query, page: 1 }))}
          />
          <div className="ml-auto flex flex-wrap items-center gap-2 sm:gap-3">
            <Select
              label="筛选版本"
              value={version}
              onChange={(version) =>
                setState((s) => ({ ...s, version, page: 1 }))
              }
              options={versionFilters}
            />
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
          <Empty>正在读取作品…</Empty>
        ) : !rows.length ? (
          <Empty>
            <p>{query.trim() || filter || version ? "未找到匹配作品" : "媒体库暂无作品"}</p>
            {query.trim() || filter || version ? (
              <Button variant="outline" onClick={() => setState((s) => ({ ...s, query: "", filter: "", version: "", page: 1 }))}>
                清除搜索和筛选
              </Button>
            ) : (
              <ButtonLink variant="outline" href="#settings">
                检查媒体库设置
              </ButtonLink>
            )}
          </Empty>
        ) : (
          <Table aria-label="作品" className="work-table">
            <TableHeader>
              <TableRow>
                <TableHead className="w-12 pl-4">{selection}<span className="mobile-select-label">选择本页</span></TableHead>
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
                    data-state={selected.has(w.id) ? "selected" : undefined}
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
                      <a
                        className="work-title block truncate font-medium underline-offset-4 hover:underline"
                        data-work-id={w.id}
                        aria-description={error || undefined}
                        href={`#library/work/${w.id}`}
                        onClick={(event) => {
                          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                          event.preventDefault();
                          open(w.id);
                        }}
                        title={w.title}
                      >
                        {w.title || w.code || "未命名作品"}
                      </a>
                    </TableCell>
                    <TableCell>
                      <span className="block truncate" title={actors}>
                        {actors}
                      </span>
                    </TableCell>
                    <TableCell className="text-xs whitespace-normal text-muted-foreground">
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
        {pages > 1 && <Pagination
          page={Math.min(page, pages)}
          pages={pages}
          pageSize={pageSize}
          onChange={(page) => setState((s) => ({ ...s, page }))}
          onPageSizeChange={(pageSize) =>
            setState((s) => ({ ...s, pageSize, page: 1 }))
          }
        />}
      </div>
    </div>
  );
}
