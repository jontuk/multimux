import { expect, it } from "vitest";
import { cleanText } from "../term/cleanText";

it("removes fences, indents and padding but leaves a backslash immediately before its newline", () => {
  const rows = [
    " ```bash",
    "   kubectl get secret \\",
    "     -o jsonpath='{.data.password}' | base64 -D | pbcopy",
    " ```",
  ];
  const selected = rows.map((row) => row.padEnd(80) + "······").join("\r\n");
  expect(cleanText(selected)).toBe("kubectl get secret \\\n-o jsonpath='{.data.password}' | base64 -D | pbcopy");
});

it("keeps internal whitespace, punctuation and blank lines but not a final newline", () => {
  expect(cleanText("\n\t  echo 'a  b · c'   \n    \n\techo `pwd`\n")).toBe("echo 'a  b · c'\n\necho `pwd`");
  expect(cleanText("  \n  ")).toBe("");
});

it("only unwraps a single enclosing fence pair", () => {
  expect(cleanText("~~~sh\n  echo hi\n~~~")).toBe("echo hi");
  expect(cleanText("```sh\n  echo hi")).toBe("```sh\necho hi");
  const multiple = "```sh\none\n```\n```sh\ntwo\n```";
  expect(cleanText(multiple)).toBe(multiple);
});
