import { STACK, type StackGroupId } from "@/lib/live/shared";

/** The integrated stack, grouped by what each part does inside a Nomad agent. */
export function StackGrid({ compact = false, groups }: { compact?: boolean; groups?: StackGroupId[] }) {
  const shown = groups ? STACK.filter((g) => groups.includes(g.id)) : STACK;
  return (
    <div className={`stack-grid${compact ? " stack-compact" : ""}`} style={{ gridTemplateColumns: `repeat(${shown.length}, minmax(0, 1fr))` }}>
      {shown.map((g) => (
        <section key={g.id} className="stack-group" aria-labelledby={`stack-${g.id}`}>
          <h3 id={`stack-${g.id}`}>{g.title}</h3>
          <p className="stack-does">{g.does}</p>
          <ul>
            {g.items.map((i) => (
              <li key={`${g.id}-${i.name}`}>
                <span className="stack-name">
                  {i.name}
                  {i.soon && <span className="stack-soon">Coming</span>}
                </span>
                {!compact && <span className="stack-item-does">{i.does}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
