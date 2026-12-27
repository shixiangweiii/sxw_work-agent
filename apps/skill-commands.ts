/** /goal 是任务命令。同名技能仍可通过 $goal 点名。 */
export function skillCommand(name: string): string {
  return name === "goal" ? "$goal" : "/" + name;
}

/** 只识别任务开头连续的完整词。遇到正文、文件路径或示例就停止，不扫描后续文字。 */
export function skillPrefix(text: string, allowDollar = true) {
  const names: string[] = [];
  let rest = text.trimStart();
  // 未启用目录时 $100 等仍是正文。/名称 仍须识别，才能提示如何启用。
  while (rest.startsWith("/") || (allowDollar && rest.startsWith("$"))) {
    const word = /^\S+/u.exec(rest)![0];
    const name = word.slice(1).normalize("NFKC");
    if (word === "/goal" || !/^[\p{L}\p{N}-]+$/u.test(name)) break;
    names.push(name);
    rest = rest.slice(word.length).trimStart();
  }
  return { names, rest };
}
