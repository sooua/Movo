import { useId, type ReactNode } from "react";
import { Switch } from "../components/arc/switch/switch";

/** A section's group: a quiet heading, then rows divided by hairlines. */
export function Group({ title, description, children }: { title?: string; description?: string; children: ReactNode }) {
  return (
    <section className="group">
      {title && (
        <header className="groupHead">
          <h3>{title}</h3>
          {description && <p>{description}</p>}
        </header>
      )}
      <div className="groupRows">{children}</div>
    </section>
  );
}

/** One setting: what it is on the left, its control on the right. */
export function SettingRow({
  title,
  description,
  stack,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  stack?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={stack ? "row stack" : "row"}>
      <div className="lbl">
        {title}
        {description ? <span className="desc">{description}</span> : null}
      </div>
      <div className="ctl">{children}</div>
    </div>
  );
}

export function SwitchRow({
  title,
  description,
  checked,
  onChange,
}: {
  title: string;
  description?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="row">
      <div className="lbl">
        <label htmlFor={id}>{title}</label>
        {description ? <span className="desc">{description}</span> : null}
      </div>
      <div className="ctl">
        <Switch id={id} checked={checked} onCheckedChange={onChange} />
      </div>
    </div>
  );
}
