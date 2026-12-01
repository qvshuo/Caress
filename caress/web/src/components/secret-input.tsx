import { Input } from "@/components/ui/input";
export function SecretInput({
  value,
  configured,
  onChange,
}: {
  value?: string;
  configured: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Input
      type="password"
      autoComplete="new-password"
      value={value ?? ""}
      placeholder={configured ? "已保存，可输入新密钥替换" : undefined}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
