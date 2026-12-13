import { SparklesIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { openAskAi } from './store';

// Stock shadcn/ui Button (default variant, size sm) with a lucide icon, as in the docs.
export function AskAiButton({ incidentId }: { incidentId: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="sm" onClick={() => openAskAi(incidentId)}>
          <SparklesIcon />
          Ask AI
        </Button>
      </TooltipTrigger>
      <TooltipContent>Ask AI about this incident</TooltipContent>
    </Tooltip>
  );
}
