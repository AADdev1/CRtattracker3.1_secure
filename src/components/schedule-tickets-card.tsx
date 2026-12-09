// Deployment Planning — the production support tickets going out with a
// deployment: list the linked tickets, add an open ticket of the same
// application, or take one off. Hidden if the tickets module isn't set up.
import { useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, X } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PRIORITY_STYLE, TicketDialog } from "@/components/ticket-dialog";
import { FEATURES } from "@/lib/release-config";
import { cn } from "@/lib/utils";
import { listScheduleTickets, setTicketDeployment } from "@/lib/prod-support.functions";

export function ScheduleTicketsCard({
  scheduleId,
  scheduleStatus,
}: {
  scheduleId: string;
  scheduleStatus: string | undefined;
}) {
  const qc = useQueryClient();
  const listFn = useServerFn(listScheduleTickets);
  const setFn = useServerFn(setTicketDeployment);
  const [pick, setPick] = useState("");
  const [openTicket, setOpenTicket] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["schedule-tickets", scheduleId],
    queryFn: () => listFn({ data: { scheduleId } }),
    enabled: FEATURES.prodSupport,
    retry: false,
  });
  const link = useMutation({
    mutationFn: (v: { id: string; scheduleId: string | null }) => setFn({ data: v }),
    onSuccess: (_r, v) => {
      setPick("");
      toast.success(v.scheduleId ? "Ticket added to the deployment" : "Ticket removed");
      qc.invalidateQueries({ queryKey: ["schedule-tickets", scheduleId] });
      qc.invalidateQueries({ queryKey: ["prod-tickets"] });
      qc.invalidateQueries({ queryKey: ["prod-ticket"] });
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : "Failed"),
  });

  if (!FEATURES.prodSupport || q.isError) return null;
  const data = q.data;
  const editable = !!data?.canWrite && scheduleStatus === "Planned";

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Production support tickets</CardTitle>
        <p className="text-xs text-muted-foreground">
          Tickets fixed in this deployment. When it's marked deployed they move to "Deployed".
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {q.isLoading && <p className="text-sm text-muted-foreground">Loading…</p>}
        {data && data.linked.length === 0 && (
          <p className="text-sm text-muted-foreground">No tickets linked.</p>
        )}
        {data && data.linked.length > 0 && (
          <ul className="divide-y rounded border">
            {data.linked.map((t) => (
              <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <button
                  type="button"
                  className="font-semibold text-primary underline-offset-2 hover:underline"
                  onClick={() => setOpenTicket(t.id)}
                >
                  {t.ticket_number}
                </button>
                <span className="min-w-0 flex-1 truncate" title={t.title}>
                  {t.title}
                </span>
                {t.priority && (
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[11px] font-medium",
                      PRIORITY_STYLE[t.priority],
                    )}
                  >
                    {t.priority}
                  </span>
                )}
                <span className="text-xs text-muted-foreground">{t.status}</span>
                {editable && (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7"
                    title="Remove from this deployment"
                    disabled={link.isPending}
                    onClick={() => link.mutate({ id: t.id, scheduleId: null })}
                  >
                    <X className="size-4" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {editable && data && (
          <div className="flex flex-wrap items-center gap-2">
            <Select value={pick} onValueChange={setPick}>
              <SelectTrigger className="w-80">
                <SelectValue
                  placeholder={
                    data.available.length ? "Choose an open ticket…" : "No open tickets to add"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                {data.available.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.ticket_number} — {t.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              size="sm"
              variant="outline"
              disabled={!pick || link.isPending}
              onClick={() => link.mutate({ id: pick, scheduleId })}
            >
              <Plus className="mr-1 size-4" /> Add ticket
            </Button>
          </div>
        )}
      </CardContent>
      {openTicket && (
        <TicketDialog
          ticketId={openTicket}
          open
          canWrite={!!data?.canWrite}
          onClose={() => {
            setOpenTicket(null);
            qc.invalidateQueries({ queryKey: ["schedule-tickets", scheduleId] });
          }}
        />
      )}
    </Card>
  );
}
