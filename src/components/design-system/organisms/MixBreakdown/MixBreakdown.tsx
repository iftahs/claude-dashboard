import { memo } from 'react';
import { GroupLabel } from '@/components/design-system/atoms/GroupLabel/GroupLabel';
import { KeyValueRow } from '@/components/design-system/molecules/KeyValueRow/KeyValueRow';
import { RankedMeterList } from '@/components/design-system/molecules/RankedMeterList/RankedMeterList';
import { Section } from '@/components/design-system/organisms/Section/Section';
import type { MixBreakdownProps } from './types';

export const MixBreakdown = memo(function MixBreakdown({ view, className }: MixBreakdownProps) {
  return (
    <Section title={view.title} description={view.description} help={view.help} state={view.state} ai={view.ai} className={className}>
      <div className="flex flex-col gap-4">
        {view.facts.length > 0 ? (
          <div className="flex flex-col gap-2 border-b border-line pb-4">
            {view.facts.map((fact) => (
              <KeyValueRow key={fact.key} label={fact.label} value={fact.value} help={fact.help} />
            ))}
          </div>
        ) : null}
        {view.groups.map((group) => (
          <div key={group.key} className="flex flex-col gap-2">
            {group.label ? <GroupLabel as="h3">{group.label}</GroupLabel> : null}
            <RankedMeterList ariaLabel={group.ariaLabel} rows={group.rows} labelWidth="lg" />
          </div>
        ))}
        {view.note ? <p className="text-caption text-fg-subtle">{view.note}</p> : null}
      </div>
    </Section>
  );
});
