"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { useMode } from "@cinatra-ai/sdk-ui/use-mode";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";

// The switch flips the MODE (cinatra#4727): it reads the resolved mode from the
// root and writes the other one as the stored preference. A person on `system`
// leaves it the moment they press the switch, as before.
export function ThemeSwitch() {
  const mode = useMode();
  const { setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return <Button variant="ghost" size="icon" className="scale-95 rounded-full" disabled />;
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      className="rounded-full"
      onClick={() => setTheme(mode === "dark" ? "light" : "dark")}
    >
      <Sun className="size-[1.2rem] scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
      <Moon className="absolute size-[1.2rem] scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
      <span className="sr-only">Toggle theme</span>
    </Button>
  );
}
