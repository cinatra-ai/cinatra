// The stock components check (cinatra#5902): the transform, the normalisation
// and the two-way ratchet, on synthetic sources, plus a read of the baseline.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { BASELINE_REL, bodyOf, findings, sha256, stateOf, transformStock } from "../check-stock-components.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const STOCK = `"use client"

import * as React from "react"
import { cn } from "cn"
import { Button } from "@/registry/radix-rhea/ui/button"
import { IconPlaceholder } from "@/app/(create)/components/icon-placeholder"

function Close({ className }: { className?: string }) {
  return (
    <Button className={cn("rounded-4xl", className)}>
      <IconPlaceholder
        lucide="XIcon"
        tabler="IconX"
        hugeicons="Cancel01Icon"
        className="size-4"
      />
    </Button>
  )
}

export { Close }
`;

const APP = `'use client';

// The close control.
import * as React from 'react';
import { XIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

function Close({ className }: { className?: string }) {
  return (
    <Button className={cn('rounded-4xl', className)}>
      <XIcon className="size-4" />
    </Button>
  );
}

export { Close };
`;

describe("the transform", () => {
  it("takes cn and the registry components from the application's paths", () => {
    const out = transformStock(STOCK);
    expect(out).toContain('import { cn } from "@/lib/utils"');
    expect(out).toContain('import { Button } from "@/components/ui/button"');
    expect(out).not.toContain("@/registry/");
  });

  it("turns an icon placeholder into its lucide icon and imports it", () => {
    const out = transformStock(STOCK);
    expect(out).not.toContain("IconPlaceholder");
    expect(out).toContain('<XIcon className="size-4" />');
    expect(out).toContain('import { XIcon } from "lucide-react"');
  });

  it("refuses a placeholder that names no lucide icon", () => {
    expect(() => transformStock('<IconPlaceholder tabler="IconX" />')).toThrow(/names no lucide icon/);
  });
});

describe("the normalisation", () => {
  it("gives a formatted application file the body of the registry source", () => {
    expect(bodyOf(APP)).toBe(bodyOf(transformStock(STOCK)));
  });

  it("keeps a changed class apart", () => {
    expect(bodyOf(APP.replace("rounded-4xl", "rounded-control"))).not.toBe(bodyOf(transformStock(STOCK)));
  });

  it("keeps a URL in a string: `//` after a colon is not a comment", () => {
    expect(bodyOf('const a = "https://example.test/x"')).toBe('consta="https://example.test/x"');
  });
});

describe("the two-way ratchet", () => {
  const body = sha256(bodyOf(transformStock(STOCK)));
  const baseline = (state) => ({ components: { close: { source: "x", body, state } } });

  it("passes when the state is the baseline's", () => {
    expect(findings(baseline("same"), () => APP)).toEqual([]);
    expect(findings(baseline("differs"), () => APP.replace("rounded-4xl", "rounded-control"))).toEqual([]);
  });

  it("names a component that drifts from the registry", () => {
    expect(findings(baseline("same"), () => APP.replace("rounded-4xl", "rounded-control"))).toEqual([
      "close: the baseline says same, the file is different from the registry component",
    ]);
  });

  it("names a component that reached the registry form and is not recorded", () => {
    expect(findings(baseline("differs"), () => APP)).toEqual(["close: the file is the registry component now; record it with --write"]);
  });

  it("names a file that is absent", () => {
    expect(stateOf(null, body)).toBe("absent");
    expect(findings(baseline("same"), () => null)).toEqual(["close: the baseline says same, the file is absent"]);
  });
});

describe("the baseline in the working tree", () => {
  it("holds the 40 components of the style, each with two hashes and a state", () => {
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, BASELINE_REL), "utf8"));
    expect(baseline.style).toBe("radix-rhea");
    const entries = Object.entries(baseline.components);
    expect(entries.length).toBe(40);
    for (const [name, entry] of entries) {
      expect(entry.source, name).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.body, name).toMatch(/^[0-9a-f]{64}$/);
      expect(["same", "differs"], name).toContain(entry.state);
    }
  });
});
