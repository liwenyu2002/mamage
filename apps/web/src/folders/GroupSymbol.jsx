import React from 'react';
import { IconGridView, IconSimilarStack, IconSparkleAI, IconTimelineFlow } from '../ui/icons';

const symbols = { timeline: IconTimelineFlow, image: IconSimilarStack, grid: IconGridView, smart: IconSparkleAI };

export default function GroupSymbol({ group }) {
  const Icon = symbols[group.symbol] || IconGridView;
  return <Icon />;
}
