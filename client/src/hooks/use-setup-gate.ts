import { useQuery } from "@tanstack/react-query";
import { SETUP_STATUS_URL, type SetupStatus } from "@/components/setup/setup-checklist";

export const WELCOME_PATH = "/welcome";

/**
 * Whether the app is still locked to the welcome screen: until the company
 * details are saved and the first client is added, nobody (admin or not) can
 * use the rest of JobsOxo. Unknown while the status loads, so nothing flashes.
 */
export function useSetupGate() {
  const query = useQuery<SetupStatus>({
    queryKey: [SETUP_STATUS_URL],
    // While locked, check now and then so a teammate's progress (an admin
    // saving the company details) moves everyone on without a reload.
    refetchInterval: (q) => (q.state.data && q.state.data.ready === false ? 15_000 : false),
  });
  const status = query.data && typeof query.data === "object" && "ready" in query.data ? query.data : undefined;
  return {
    status,
    known: !!status,
    locked: status ? !status.ready : false,
    /** 1 = company details, 2 = first client. */
    step: status && !status.companyDetails ? 1 : 2,
  };
}
