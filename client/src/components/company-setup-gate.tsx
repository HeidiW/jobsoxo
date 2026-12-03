import { useEffect } from "react";
import { useLocation } from "wouter";
import { useSetupGate, WELCOME_PATH } from "@/hooks/use-setup-gate";

/**
 * Keeps everyone on the welcome screen until the company details are saved
 * and the first client is added, then sends them on to the Dashboard.
 */
export function CompanySetupGate() {
  const { known, locked } = useSetupGate();
  const [location, setLocation] = useLocation();

  useEffect(() => {
    if (!known) return;
    if (locked && location !== WELCOME_PATH) setLocation(WELCOME_PATH, { replace: true });
    if (!locked && location === WELCOME_PATH) setLocation("/", { replace: true });
  }, [known, locked, location, setLocation]);

  return null;
}
