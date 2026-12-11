"use client";
import { useState, useTransition } from "react";
import Papa from "papaparse";
import Link from "next/link";
import { ACCESS_TYPES } from "@/lib/status";
import { importMembers, type ImportRow } from "@/app/actions";

function pick(row: Record<string, string>, ...keys: RegExp[]) {
  for (const k of Object.keys(row)) if (keys.some((r) => r.test(k.trim()))) return row[k]?.trim() ?? "";
  return "";
}

export default function ImportForm({ existing }: { existing: string[] }) {
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [pending, start] = useTransition();
  const known = new Set(existing);

  function onFile(f: File | undefined) {
    setError(""); setResult("");
    if (!f) return;
    Papa.parse<Record<string, string>>(f, {
      header: true, skipEmptyLines: true,
      complete: (res) => {
        const out: ImportRow[] = [];
        for (const r of res.data) {
          const email = pick(r, /^e-?mail/i, /имейл/i).toLowerCase();
          if (!email) continue;
          let name = pick(r, /^(full ?name|name|име)$/i);
          if (!name) name = [pick(r, /^first ?name$/i, /^име$/i), pick(r, /^last ?name$/i, /^фамилия$/i)].filter(Boolean).join(" ");
          out.push({ full_name: name, email, access: "skool_billing" });
        }
        if (!out.length) setError("Не намерих колона с имейли във файла.");
        setRows(out);
      },
      error: () => setError("Файлът не може да се прочете."),
    });
  }

  function setAll(access: string) { setRows((r) => r.map((x) => ({ ...x, access }))); }

  return (
    <div className="panel">
      <p>Качи CSV от Skool. За всеки човек избери как плаща. Никой не се мигрира автоматично и нито едно плащане не се променя.</p>
      <p><input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} /></p>
      {error && <div className="msg-err">{error}</div>}
      {rows.length > 0 && (
        <>
          <p className="tools">
            <span className="muted">Задай на всички:</span>
            <select onChange={(e) => e.target.value && setAll(e.target.value)} defaultValue="">
              <option value="">—</option>
              {Object.entries(ACCESS_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </p>
          <div className="tablewrap">
            <table className="imp">
              <thead><tr><th>Име</th><th>Имейл</th><th>Тип достъп</th><th>Проверка</th></tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.full_name || <span className="flag">без име</span>}</td>
                    <td>{r.email}</td>
                    <td>
                      <select value={r.access} onChange={(e) => setRows((all) => all.map((x, j) => (j === i ? { ...x, access: e.target.value } : x)))}>
                        {Object.entries(ACCESS_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                      </select>
                    </td>
                    <td>{known.has(r.email) ? <span className="flag">Вече съществува</span> : <span className="muted">Нов</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="tools">
            <button className="btn primary" disabled={pending} onClick={() => start(async () => {
              const r = await importMembers(rows);
              setResult(`Готово: ${r.created} нови, ${r.updated} обновени, ${r.skipped} пропуснати, ${r.flagged} с риск от двойно плащане.`);
              setRows([]);
            })}>{pending ? "Импортиране…" : `Импортирай ${rows.length}`}</button>
            <button className="btn" onClick={() => setRows([])}>Откажи</button>
          </p>
        </>
      )}
      {result && <div className="msg-ok">{result} <Link href="/">Към списъка →</Link></div>}
    </div>
  );
}
