import type { InvoiceStatus } from "@prisma/client";
import type { Metadata } from "next";
import Link from "next/link";
import { STATUS_INFO, StatusLegend } from "@/components/badges";
import { InvoiceActions, invoiceNotice } from "@/components/invoice-actions";
import { InvoiceTable, toInvoiceRow } from "@/components/invoice-table";
import { Notices } from "@/components/notices";
import { listInvoices, PAGE_SIZE } from "@/lib/admin/invoices";
import { euros } from "@/lib/format";
import { prisma } from "@/lib/prisma";

export const metadata: Metadata = { title: "Invoices" };

const STATUSES: InvoiceStatus[] = ["ISSUED", "PENDING", "FAILED", "DELETED"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function romeToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome" }).format(new Date());
}

function presets(): { label: string; from: string; to: string }[] {
  const today = romeToday();
  const [y, m] = today.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  const monthStart = `${y}-${pad(m)}-01`;
  const prevY = m === 1 ? y - 1 : y;
  const prevM = m === 1 ? 12 : m - 1;
  const prevStart = `${prevY}-${pad(prevM)}-01`;
  const prevEnd = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
  return [
    { label: "This month", from: monthStart, to: today },
    { label: "Last month", from: prevStart, to: prevEnd },
    { label: `Year ${y}`, from: `${y}-01-01`, to: today },
  ];
}

export default async function AllInvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string;
    project?: string;
    from?: string;
    to?: string;
    page?: string;
    notice?: string;
  }>;
}) {
  const query = await searchParams;
  const projects = await prisma.project.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });

  const status = STATUSES.find((s) => s === query.status);
  const projectId = projects.find((t) => t.id === query.project)?.id;
  const from = query.from && DAY.test(query.from) ? query.from : undefined;
  const to = query.to && DAY.test(query.to) ? query.to : undefined;
  const page = Math.max(1, Number.parseInt(query.page ?? "1", 10) || 1);

  const { invoices, counts, live: issued, total } = await listInvoices({ projectId, status, from, to, page });
  const all = STATUSES.filter((s) => s !== "DELETED").reduce((sum, s) => sum + counts[s], 0);
  const { notice, error } = invoiceNotice(query.notice);

  const href = (over: Partial<Record<"status" | "project" | "from" | "to" | "page", string | undefined>>) => {
    const values = { status, project: projectId, from, to, page: undefined as string | undefined, ...over };
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(values)) if (v) qs.set(k, v);
    const str = qs.toString();
    return str ? `/admin/invoices?${str}` : "/admin/invoices";
  };
  const filtered = Boolean(projectId || from || to);

  return (
    <>
      <div className="page-head">
        <h1>Invoices</h1>
        <p className="sub">
          Every invoice of every project. Filter by project and period. Anything not sent to SDI can be deleted.
        </p>
      </div>
      <Notices notice={notice} error={error} />

      <form method="get" action="/admin/invoices" className="filters">
        {status && <input type="hidden" name="status" value={status} />}
        <div className="field">
          <label htmlFor="project">Project</label>
          <select id="project" name="project" defaultValue={projectId ?? ""}>
            <option value="">All projects</option>
            {projects.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field narrow">
          <label htmlFor="from">From</label>
          <input id="from" name="from" type="date" defaultValue={from} />
        </div>
        <div className="field narrow">
          <label htmlFor="to">To</label>
          <input id="to" name="to" type="date" defaultValue={to} />
        </div>
        <div className="btn-row">
          <button type="submit" className="btn">
            Apply
          </button>
          {filtered && (
            <Link href={href({ project: undefined, from: undefined, to: undefined })} className="btn secondary">
              Clear
            </Link>
          )}
        </div>
        <div className="btn-row" style={{ flexBasis: "100%", gap: "6px 18px", fontSize: 14 }}>
          <span className="hint">Quick periods:</span>
          {presets().map((p) => (
            <Link key={p.label} href={href({ from: p.from, to: p.to })}>
              {p.label}
            </Link>
          ))}
        </div>
      </form>

      <nav className="status-tabs" aria-label="Filter by status">
        <Link href={href({ status: undefined })} className="status-tab" aria-current={!status ? "true" : undefined}>
          All <span className="count">{all}</span>
        </Link>
        {STATUSES.map((s) => (
          <Link key={s} href={href({ status: s })} className="status-tab" aria-current={status === s ? "true" : undefined}>
            {STATUS_INFO[s].label} <span className="count">{counts[s]}</span>
          </Link>
        ))}
      </nav>

      <p className="totals">
        <span>
          Real invoices issued: <strong>{issued.count}</strong>
        </span>
        <span>
          Amount: <strong>{euros(issued.amountCents)}</strong>
        </span>
        <span>
          Stamp duty: <strong>{euros(issued.stampDutyCents)}</strong>
        </span>
        <span className="hint">Dry runs, failed and deleted invoices are not counted.</span>
      </p>

      {invoices.length === 0 ? (
        <div className="empty" style={{ borderTop: "2px solid var(--rule)" }}>
          <h2>No invoices match</h2>
          <p>
            {filtered || status
              ? "Nothing for these filters. Widen the period or pick another project or status."
              : "Invoices appear here as soon as an app sends its first request to the API."}
          </p>
          {(filtered || status) && (
            <Link href="/admin/invoices" className="btn secondary">
              Show all invoices
            </Link>
          )}
        </div>
      ) : (
        <InvoiceTable
          invoices={invoices.map(toInvoiceRow)}
          showProject
          actions={(inv) =>
            inv.project || inv.appleAccount ? (
              <InvoiceActions
                inv={inv}
                owner={inv.project ? { projectId: inv.project.id } : { appleAccountId: inv.appleAccount!.id }}
                returnTo={href({ page: page > 1 ? String(page) : undefined })}
              />
            ) : null
          }
        />
      )}

      {(page > 1 || page * PAGE_SIZE < total) && (
        <div className="pager">
          {page > 1 ? <Link href={href({ page: String(page - 1) })}>Newer</Link> : <span />}
          <span className="num">
            {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total}
          </span>
          {page * PAGE_SIZE < total ? <Link href={href({ page: String(page + 1) })}>Older</Link> : <span />}
        </div>
      )}

      <section style={{ marginTop: 48 }}>
        <h2 className="subhead">What the statuses mean</h2>
        <StatusLegend />
      </section>
    </>
  );
}
