import { useRef } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";

export interface Confirmation {
  count: number;
  resolve: (answer: boolean) => void;
}

export function ConfirmationDialog({
  value,
  close,
}: {
  value: Confirmation | null;
  close: (answer: boolean) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open={!!value}
      onOpenChange={(open) => {
        if (!open) close(false);
      }}
    >
      <DialogContent
        initialFocus={cancel}
        showCloseButton={false}
        className="max-h-[85dvh] overflow-y-auto"
      >
        <DialogHeader className="pr-0 text-left">
          <DialogTitle>替换元数据和图片？</DialogTitle>
          <DialogDescription>
            将更新所选 {value?.count ?? 0} 部作品及其关联分集并写回 Emby，来源未提供的元数据和背景图会清空，写入失败时可能只保存部分更改。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="flex-row justify-end">
          <Button ref={cancel} variant="outline" onClick={() => close(false)}>
            取消
          </Button>
          <Button variant="destructive" onClick={() => close(true)}>替换</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
