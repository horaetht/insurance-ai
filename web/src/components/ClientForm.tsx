import { useEffect, useRef, useState } from "react";
import type { ClientProfile, Coverage } from "../domain/client";
import { GOAL_OPTIONS, INTERVIEW_AGE_BASIS, SEX_LABELS, SMOKING_LABELS, SOURCE_LABELS, addGoal, ageReadiness, formatMoney } from "../domain/client";
import { Choice, NumberInput, TextInput, levelOptions } from "./fields";
import { NeedsAnalysisPanel } from "./NeedsAnalysisPanel";

interface Props {
  client: ClientProfile;
  onChange: (patch: Partial<ClientProfile>) => void;
}

const currencyOptions = ["HKD", "USD", "CNY", "MOP"].map((value) => ({ value, label: value }));

export function ClientForm({ client, onChange }: Props) {
  const cur = client.currency;
  return (
    <div className="stack">
      <section className="card">
        <h2>基本情況</h2>
        <div className="grid">
          <AgeField client={client} onChange={onChange} />
          <Choice
            label="性別"
            value={client.sex}
            options={Object.entries(SEX_LABELS).map(([value, label]) => ({ value: value as Exclude<ClientProfile["sex"], null>, label }))}
            hint="按投保文件所需資料確認；未了解時保留未知。"
            onChange={(sex) => onChange({ sex })}
          />
          <NumberInput label="受養人數目" unit="人" value={client.dependents} onChange={(dependents) => onChange({ dependents })} />
          <TextInput label="居住地" value={client.residence} onChange={(residence) => onChange({ residence })} />
          <TextInput
            label="職業概況"
            value={client.occupation_summary}
            multiline
            onChange={(occupation_summary) => onChange({ occupation_summary })}
          />
        </div>
      </section>

      <section className="card">
        <h2>收支與預算</h2>
        <div className="grid">
          <Choice
            label="金額幣種"
            value={client.currency}
            options={currencyOptions}
            hint="所有金額使用同一幣種。"
            allowUnknown={false}
            onChange={(currency) => currency && onChange({ currency })}
          />
          <NumberInput label="每月收入" unit={`${cur}／月`} value={client.monthly_income} onChange={(monthly_income) => onChange({ monthly_income })} />
          <NumberInput label="每月開支" unit={`${cur}／月`} value={client.monthly_expenses} onChange={(monthly_expenses) => onChange({ monthly_expenses })} />
          <NumberInput label="負債總額" unit={cur} value={client.total_debt} onChange={(total_debt) => onChange({ total_debt })} />
          <NumberInput label="流動資產" unit={cur} value={client.liquid_assets} onChange={(liquid_assets) => onChange({ liquid_assets })} />
          <NumberInput
            label="可持續保費預算"
            unit={`${cur}／年`}
            hint="以收入較低的月份也能負擔為準。"
            value={client.annual_premium_budget}
            onChange={(annual_premium_budget) => onChange({ annual_premium_budget })}
          />
        </div>
      </section>

      <section className="card">
        <h2>現有保障</h2>
        <CoverageEditor client={client} onChange={onChange} />
      </section>

      <section className="card">
        <h2>目標與風險</h2>
        <div className="stack">
          <GoalsEditor goals={client.goals} onChange={(goals) => onChange({ goals })} />
          <NeedsAnalysisPanel client={client} onChange={onChange} />
          <div className="grid">
            <NumberInput
              label="幾年後需要用錢"
              unit="年"
              value={client.years_until_funds_needed}
              onChange={(years_until_funds_needed) => onChange({ years_until_funds_needed })}
            />
            <TextInput label="偏好保單幣種" value={client.preferred_currency} onChange={(preferred_currency) => onChange({ preferred_currency })} />
            <Choice label="風險意願" value={client.risk_tolerance} options={levelOptions} onChange={(risk_tolerance) => onChange({ risk_tolerance })} />
            <Choice
              label="損失承受能力"
              value={client.loss_capacity}
              options={levelOptions}
              hint="財務上能承受多少損失，與風險意願分開評估。"
              onChange={(loss_capacity) => onChange({ loss_capacity })}
            />
          </div>
        </div>
      </section>

      <section className="card">
        <h2>健康（只作補問記錄）</h2>
        <div className="grid">
          <Choice
            label="吸煙狀況"
            value={client.smoking_status}
            options={Object.entries(SMOKING_LABELS).map(([value, label]) => ({ value, label }))}
            onChange={(smoking_status) => onChange({ smoking_status })}
          />
          <TextInput
            label="健康狀況摘要"
            value={client.health_summary}
            multiline
            hint="不收集詳細病歷。核保結果只能以正式核保為準。"
            onChange={(health_summary) => onChange({ health_summary })}
          />
        </div>
      </section>
    </div>
  );
}

// The insured's age nearest birthday (#5). Typing it here records that basis; a blank field records neither. An age
// applied from the AI analysis keeps no basis until the adviser confirms the number, and matching waits for that.
export const AGE_LABEL = "受保人投保年齡（最接近生日）";

function AgeField({ client, onChange }: Props) {
  const unconfirmed = ageReadiness(client) === "age_unconfirmed";
  return (
    <div className="age-field" id="age-field">
      <NumberInput
        label={AGE_LABEL}
        unit="歲"
        value={client.age}
        hint="請填寫按最接近生日方式確認的投保年齡；系統不會自動換算足歲。"
        onChange={(age) => onChange({ age, age_basis: age === null ? null : INTERVIEW_AGE_BASIS })}
      />
      {unconfirmed && (
        <div className="age-confirm" role="status">
          <p className="field-hint">此年齡不是在此欄輸入（例如由 AI 描述套用），未確認為最接近生日投保年齡，確認前不會用作產品配對。</p>
          <button type="button" className="btn-secondary" onClick={() => onChange({ age_basis: INTERVIEW_AGE_BASIS })}>
            已確認此數字為最接近生日投保年齡
          </button>
        </div>
      )}
    </div>
  );
}

function CoverageEditor({ client, onChange }: Props) {
  const coverage = client.existing_coverage;
  const state = client.existing_coverage_status;
  const [draft, setDraft] = useState<{ type: string; source: Coverage["source"] }>({ type: "", source: "personal" });

  const add = () => {
    if (!draft.type.trim()) return;
    const item: Coverage = { coverage_type: draft.type.trim(), source: draft.source, sum_assured: null, currency: client.currency };
    onChange({ existing_coverage_status: "some", existing_coverage: [...(coverage ?? []), item] });
    setDraft({ type: "", source: draft.source });
  };

  return (
    <div className="stack-sm">
      <div className="segmented" role="radiogroup" aria-label="現有保障狀態">
        <button type="button" role="radio" aria-checked={state === "unknown"} onClick={() => onChange({ existing_coverage_status: "unknown", existing_coverage: null })}>
          未確認
        </button>
        <button type="button" role="radio" aria-checked={state === "none"} onClick={() => onChange({ existing_coverage_status: "none", existing_coverage: [] })}>
          確認沒有保障
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={state === "some"}
          onClick={() => state !== "some" && onChange({ existing_coverage_status: "some", existing_coverage: [] })}
        >
          有保障
        </button>
      </div>
      <p className="field-hint">「未確認」與「確認沒有保障」不同；未確認時需要補問。</p>

      {state === "some" && !coverage?.length && <p className="field-hint">已記錄有保障；請補充保障類型及來源。</p>}

      {coverage && coverage.length > 0 && (
        <ul className="coverage-list">
          {coverage.map((item, index) => (
            <li key={`${item.coverage_type}-${index}`}>
              <div>
                <strong>{item.coverage_type}</strong>
                <span className="muted">
                  {SOURCE_LABELS[item.source]}・保額 {formatMoney(item.sum_assured, item.currency)}
                </span>
              </div>
              <button
                type="button"
                className="btn-ghost"
                aria-label={`移除 ${item.coverage_type}`}
                onClick={() => onChange({ existing_coverage: coverage.filter((_, i) => i !== index) })}
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      )}

      {state === "some" && (
        <div className="inline-add">
          <input
            type="text"
            aria-label="保障類型"
            placeholder="保障類型，例如團體住院醫療"
            value={draft.type}
            onChange={(e) => setDraft({ ...draft, type: e.target.value })}
          />
          <div className="segmented compact" role="radiogroup" aria-label="保障來源">
            {(["personal", "employer"] as const).map((source) => (
              <button key={source} type="button" role="radio" aria-checked={draft.source === source} onClick={() => setDraft({ ...draft, source })}>
                {SOURCE_LABELS[source]}
              </button>
            ))}
          </div>
          <button type="button" className="btn-secondary" onClick={add} disabled={!draft.type.trim()}>
            新增
          </button>
        </div>
      )}
    </div>
  );
}

function GoalsEditor({ goals, onChange }: { goals: string[]; onChange: (goals: string[]) => void }) {
  const available = GOAL_OPTIONS.filter((goal) => !goals.includes(goal));
  const fieldRef = useRef<HTMLDivElement>(null);
  const refocusIndex = useRef<number | null>(null);
  // An added option leaves the picker; keep keyboard focus there instead of dropping it to the page.
  useEffect(() => {
    const index = refocusIndex.current;
    if (index === null) return;
    refocusIndex.current = null;
    const options = fieldRef.current?.querySelectorAll<HTMLButtonElement>(".goal-options button");
    const removes = fieldRef.current?.querySelectorAll<HTMLButtonElement>(".chips button");
    (options?.[Math.min(index, options.length - 1)] ?? removes?.[removes.length - 1])?.focus();
  }, [goals]);
  const add = (goal: string, index: number, button: HTMLButtonElement) => {
    if (document.activeElement === button) refocusIndex.current = index;
    onChange(addGoal(goals, goal));
  };
  return (
    <div className="field" ref={fieldRef}>
      <div className="field-head">
        <label id="goals-label">目標（按優先次序）</label>
      </div>
      {goals.length === 0 ? (
        <p className="field-hint">尚未記錄目標。</p>
      ) : (
        <ol className="chips">
          {goals.map((goal, index) => (
            <li key={goal}>
              <span className="chip-index">{index + 1}</span>
              {goal}
              <button type="button" aria-label={`移除目標 ${goal}`} onClick={() => onChange(goals.filter((g) => g !== goal))}>
                ×
              </button>
            </li>
          ))}
        </ol>
      )}
      {available.length > 0 && (
        <>
          <p className="field-hint">點選以加入，先選的優先。</p>
          <div className="goal-options" role="group" aria-labelledby="goals-label">
            {available.map((goal, index) => (
              <button key={goal} type="button" aria-label={`加入目標 ${goal}`} onClick={(e) => add(goal, index, e.currentTarget)}>
                ＋ {goal}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

