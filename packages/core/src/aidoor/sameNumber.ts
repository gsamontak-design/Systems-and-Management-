/** Whether what someone typed ("inv 12", "#12", "12") is this document's number ("INV-12"). */
export function sameNumber(asked: string, label: string): boolean {
  const typed = /^([a-z]*)\s*[-#]?\s*(\d+)$/i.exec(asked.trim());
  const [kind = '', number = ''] = label.split('-');
  return (
    typed !== null &&
    Number(typed[2]) === Number(number) &&
    (typed[1] === '' || typed[1]?.toLowerCase() === kind.toLowerCase())
  );
}
