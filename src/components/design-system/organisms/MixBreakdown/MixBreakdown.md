# MixBreakdown

**Level:** Organism
**Purpose:** Card that splits one count into who or what it came from: a few headline facts, then a ranked list of the parts with their counts and shares, one list per platform under Both.

## When to use

- The Insights page: how tool calls were approved (Reliability) and who started turns (Pace).
- Any breakdown of one total into a handful of named causes, with a second figure per row.

## When NOT to use

- A ranking of many named things - use the card for that list (`ToolUsage`, `FileChurn`).
- A share against a limit - use `MeterRow`.
- A split over time - use a chart.

## Props

| Prop | Type | Default | Description |
|---|---|---|---|
| `view` | `MixBreakdownView` | required | Built by `buildPermissionMix()` or `buildTurnOrigins()` in `@/lib/views/insights`. |
| `className` | `string` | - | Extra classes merged onto the card. |

`MixBreakdownView` fields:

| Field | Type | Description |
|---|---|---|
| `title`, `description`, `help` | `string` | The card header. |
| `state` | `SectionState \| null` | Loading, error or empty; null once there is data. |
| `ai` | `SectionAi \| null` | The AI explanation affordance. |
| `facts` | `{ key, label, value, help? }[]` | Headline figures above the lists; hidden when empty. |
| `groups` | `{ key, label, ariaLabel, rows }[]` | One ranked list per group. `label` is the platform name under Both and `null` otherwise; `rows` are `RankedMeterList` rows. |
| `note` | `string \| null` | A line under the lists, for what the figures leave out. |

## States

- `loading` - bar skeleton. `error` - the request failed with nothing earlier to show. `empty` - nothing recorded in the window.
- One platform - one list. Both - a list per platform, each under its name.

## Usage

```tsx
import { MixBreakdown } from '@/components/design-system/organisms/MixBreakdown/MixBreakdown';
```

```tsx
<MixBreakdown view={page.permissions} />
```

## a11y

- Each list is named by its `ariaLabel`; each platform heading is a real `h3`.
- Every row says its count and share in text, so the bar is never the only signal.

## Notes

- Memoised on `view`: build it in the page hook.
- A row's second figure (declines, median time) shares one column, which appears when any row has one.
