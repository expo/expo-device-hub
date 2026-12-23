import { afterEach, expect, spyOn, test } from "bun:test";
import { startTransition, Suspense, useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { androidPermissionsBackend } from "../android-permissions";
import { useAppPermissions } from "../useAppPermissions";
import { type PermissionsBackend } from "../app-permissions";
import { type AppPermission } from "../types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let renderer: ReactTestRenderer;
let client: ReturnType<typeof useAppPermissions>;
const rows = (state: AppPermission["state"]): AppPermission[] => [
  { id: "camera", label: "Camera", state },
];
function deferred<T = AppPermission[]>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function Harness({
  backend,
  app = "app",
  host = "http://host-a/sim",
  active = true,
}: {
  backend: PermissionsBackend;
  app?: string | null;
  host?: string;
  active?: boolean;
}) {
  client = useAppPermissions({
    active,
    backend,
    appId: app,
    targetId: JSON.stringify([host, "device"]),
  });
  return null;
}
afterEach(async () => {
  await act(async () => renderer?.unmount());
});

test("a suspended backend replacement leaves the committed target intact", async () => {
  const backend: PermissionsBackend = {
    list: async () => rows("granted"),
    write: async () => [],
    reset: async () => [],
  };
  const replacement = { ...backend, list: async () => rows("denied") };
  const suspended = deferred<never>();
  let attempted = false;
  function Target({ blocked }: { blocked: boolean }) {
    const value = useAppPermissions({
      active: true,
      backend: blocked ? replacement : backend,
      appId: "app",
      targetId: "host",
    });
    useLayoutEffect(() => {
      client = value;
    });
    if (blocked) {
      attempted = true;
      throw suspended.promise;
    }
    return null;
  }
  const tree = (blocked: boolean) => (
    <Suspense fallback={null}>
      <Target blocked={blocked} />
    </Suspense>
  );
  await act(async () => {
    renderer = create(tree(false));
  });
  const empty = client.permissionsPending;
  await act(async () => startTransition(() => renderer.update(tree(true))));
  expect(attempted).toBe(true);
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0]?.state).toBe("granted");
  expect(client.permissionsPending).toBe(empty);
});

test("a read started before a write cannot overwrite that write's confirmed state", async () => {
  const poll = deferred();
  const write = deferred();
  let lists = 0;
  const backend: PermissionsBackend = {
    list: () => (++lists === 1 ? Promise.resolve(rows("denied")) : poll.promise),
    write: () => write.promise,
    reset: async () => rows("undetermined"),
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => write.resolve(rows("granted")));
  expect(client.permissions?.[0].state).toBe("granted");
  await act(async () => poll.resolve(rows("denied")));
  expect(client.permissions?.[0].state).toBe("granted");
});

test("overlapping and later successful reads do not erase a failed mutation", async () => {
  const poll = deferred();
  const write = deferred();
  let lists = 0;
  const backend: PermissionsBackend = {
    list: () =>
      ++lists === 1
        ? Promise.resolve(rows("denied"))
        : lists === 2
          ? poll.promise
          : Promise.resolve(rows("granted")),
    write: () => write.promise,
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => write.reject(new Error("native service refused grant")));
  await act(async () => poll.resolve(rows("denied")));
  expect(client.permissionsError).toBe("native service refused grant");
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0].state).toBe("granted");
  expect(client.permissionsError).toBe("native service refused grant");
});

test("polls coalesce while pending and an old target cannot block the new one", async () => {
  const old = deferred();
  const next = deferred();
  let lists = 0;
  const backend: PermissionsBackend = {
    list: () => (++lists === 1 ? old.promise : next.promise),
    write: async () => [],
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => {
    client.refreshPermissions();
    client.refreshPermissions();
    client.refreshPermissions();
  });
  expect(lists).toBe(1);
  await act(async () => renderer.update(<Harness backend={backend} app="new-app" />));
  await act(async () => client.refreshPermissions());
  expect(lists).toBe(2);
  await act(async () => old.resolve(rows("denied")));
  expect(client.permissions).toBeNull();
  await act(async () => next.resolve(rows("granted")));
  expect(client.permissions?.[0].state).toBe("granted");
});

test("a failed reset keeps its error while readback reflects partial changes", async () => {
  const reset = deferred();
  let state = rows("granted");
  const backend: PermissionsBackend = {
    list: async () => state,
    write: async () => [],
    reset: () => reset.promise,
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.resetPermissions());
  await act(async () => reset.reject(new Error("one service failed to reset")));
  state = rows("undetermined");
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0].state).toBe("undetermined");
  expect(client.permissionsError).toBe("one service failed to reset");
  await act(async () => renderer.update(<Harness backend={backend} app="different-app" />));
  expect(client.permissionsError).toBeNull();
});

test("returning to an app retains its reset lock through readback, even with a new backend", async () => {
  const reset = deferred();
  const calls: string[] = [];
  let current = rows("granted");
  const backend: PermissionsBackend = {
    list: async () => current,
    write: async (app) => {
      calls.push(`write:${app}`);
      return rows("granted");
    },
    reset: (app) => {
      calls.push(`reset:${app}`);
      return reset.promise.then((next) => {
        current = next;
        return next;
      });
    },
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} app="A" />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.resetPermissions());
  await act(async () => renderer.update(<Harness backend={backend} app="B" />));
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  const reconnected = { ...backend };
  await act(async () => renderer.update(<Harness backend={reconnected} app="A" />));
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () => client.setPermission("camera", "grant"));
  expect(calls).toEqual(["reset:A", "write:B"]);
  await act(async () => reset.resolve(rows("undetermined")));
  expect(client.permissionsPending.size).toBe(0);
  expect(client.permissions?.[0].state).toBe("undetermined");
});

test("replacing a backend starts a fresh read and rejects the retired response", async () => {
  const old = deferred();
  const fresh = deferred();
  const backend: PermissionsBackend = {
    list: () => old.promise,
    write: async () => [],
    reset: async () => [],
  };
  let reads = 0;
  const replacement = {
    ...backend,
    list: () => {
      reads++;
      return fresh.promise;
    },
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => renderer.update(<Harness backend={replacement} />));
  await act(async () => client.refreshPermissions());
  expect(reads).toBe(1);
  await act(async () => fresh.resolve(rows("granted")));
  await act(async () => old.resolve(rows("denied")));
  expect(client.permissions?.[0].state).toBe("granted");
});

test("failed recovery keeps ownership until a later successful read", async () => {
  const reset = deferred();
  let reads = 0;
  let writes = 0;
  const backend: PermissionsBackend = {
    list: async () => {
      if (++reads === 2) throw new Error("read disconnected");
      return rows(reads === 1 ? "granted" : "undetermined");
    },
    reset: () => reset.promise,
    write: async () => {
      writes++;
      return [];
    },
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.resetPermissions());
  await act(async () => reset.reject(new Error("write disconnected")));
  expect(client.permissionsPending.has("camera")).toBe(true);
  expect(client.permissionsError).toContain("write disconnected");
  expect(client.permissionsError).toContain("Readback: read disconnected");
  await act(async () => client.setPermission("camera", "grant"));
  expect(writes).toBe(0);
  await act(async () => client.refreshPermissions());
  expect(client.permissionsPending.size).toBe(0);
  expect(client.permissions?.[0].state).toBe("undetermined");
  expect(client.permissionsError).toBe("write disconnected");
});

test.each(["grant", "reset"] as const)(
  "recovery clears the alert after an acknowledged Android %s",
  async (action) => {
    const recovery = deferred<Response>();
    const initialGrant = action === "reset";
    const permissionResponse = (granted: boolean) =>
      Response.json({ ok: true, permissions: [{ name: "camera", granted }] });
    let reads = 0;
    const backend = androidPermissionsBackend("http://host-a/emu", "device", async (_url, init) => {
      if (init?.method === "POST") return Response.json({ ok: true });
      if (++reads === 1) return permissionResponse(initialGrant);
      if (reads === 2) return Response.json({ error: "ADB list failed" }, { status: 502 });
      return recovery.promise;
    });
    await act(async () => {
      renderer = create(<Harness backend={backend} />);
    });
    await act(async () => client.refreshPermissions());
    await act(async () => {
      if (action === "reset") client.resetPermissions();
      else client.setPermission("camera", "grant");
    });
    expect(reads).toBe(3);
    expect(client.permissionsPending.has("camera")).toBe(true);
    expect(client.permissionsError).toBe("ADB list failed");
    expect(client.permissionsCanRetry).toBe(true);

    await act(async () => recovery.resolve(permissionResponse(!initialGrant)));
    expect(client.permissions?.[0].state).toBe(initialGrant ? "denied" : "granted");
    expect(client.permissionsPending.size).toBe(0);
    expect(client.permissionsCanRetry).toBe(false);
    expect(client.permissionsError).toBeNull();
  },
);

test("a hung Android readback times out and lets Retry recover pending state", async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  let reads = 0;
  const backend = androidPermissionsBackend("http://host-a/emu", "device", async (_url, init) => {
    if (init?.method === "POST") throw new Error("write disconnected");
    if (++reads === 2) {
      return {
        ok: true,
        json: () =>
          new Promise((_, reject) => {
            const signal = init!.signal!;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      } as Response;
    }
    return Response.json({ ok: true, permissions: [{ name: "camera", granted: reads === 1 }] });
  });
  try {
    await act(async () => {
      renderer = create(<Harness backend={backend} />);
    });
    await act(async () => client.refreshPermissions());
    await act(async () => client.setPermission("camera", "revoke"));
    expect(reads).toBe(2);
    expect(client.permissionsPending.has("camera")).toBe(true);
    await act(async () => client.refreshPermissions());
    expect(reads).toBe(2);
    await act(async () => deadline.abort(new DOMException("Read timed out", "TimeoutError")));
    expect(client.permissionsError).toBe("write disconnected. Readback: Read timed out");
    expect(client.permissionsPending.has("camera")).toBe(true);
    timeout.mockRestore();
    await act(async () => client.refreshPermissions());
    expect(reads).toBe(3);
    expect(client.permissionsPending.size).toBe(0);
    expect(client.permissions?.[0].state).toBe("denied");
    expect(client.permissionsCanRetry).toBe(false);
  } finally {
    timeout.mockRestore();
  }
});

test("a recovery snapshot cannot overwrite another permission's newer write", async () => {
  const camera = deferred();
  const recovery = deferred();
  const both = (mic: AppPermission["state"]): AppPermission[] => [
    ...rows("granted"),
    { id: "microphone", label: "Microphone", state: mic },
  ];
  let reads = 0;
  const backend: PermissionsBackend = {
    list: () => (++reads === 1 ? Promise.resolve(both("granted")) : recovery.promise),
    reset: async () => [],
    write: (_app, id) => (id === "camera" ? camera.promise : Promise.resolve(both("denied"))),
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => camera.reject(new Error("camera failed")));
  await act(async () => client.setPermission("microphone", "revoke"));
  await act(async () => recovery.resolve(both("granted")));
  expect(client.permissions?.find((p) => p.id === "microphone")?.state).toBe("denied");
});

test("a retired backend's recovery snapshot cannot replace a fresh backend read", async () => {
  const write = deferred();
  const recovery = deferred();
  let reads = 0;
  const backend: PermissionsBackend = {
    list: () => (++reads === 1 ? Promise.resolve(rows("granted")) : recovery.promise),
    write: () => write.promise,
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => write.reject(new Error("socket closed")));
  const fresh = { ...backend, list: async () => rows("denied") };
  await act(async () => renderer.update(<Harness backend={fresh} />));
  await act(async () => client.refreshPermissions());
  await act(async () => recovery.resolve(rows("granted")));
  expect(client.permissions?.[0].state).toBe("denied");
  expect(client.permissionsPending.size).toBe(0);
});

test("backend replacement clears stale rows while retaining an outstanding reset", async () => {
  const reset = deferred();
  const backend: PermissionsBackend = {
    list: async () => rows("granted"),
    write: async () => [],
    reset: () => reset.promise,
  };
  let reads = 0;
  const replacement = {
    ...backend,
    list: async () => {
      if (++reads === 1) throw new Error("replacement unavailable");
      return rows("undetermined");
    },
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.resetPermissions());
  await act(async () => renderer.update(<Harness backend={replacement} />));
  expect(client.permissions).toBeNull();
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () => client.refreshPermissions());
  expect(reads).toBe(0);
  expect(client.permissions).toBeNull();
  expect(client.permissionsError).toBeNull();
  await act(async () => reset.resolve(rows("undetermined")));
  expect(client.permissionsError).toBe("replacement unavailable");
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0].state).toBe("undetermined");
  expect(client.permissionsPending.size).toBe(0);
});

test("same-UDID hosts have independent controls and returning retains the original reset", async () => {
  const reset = deferred();
  const calls: string[] = [];
  const a: PermissionsBackend = {
    list: async () => rows("granted"),
    write: async () => {
      calls.push("write:A");
      return rows("granted");
    },
    reset: () => {
      calls.push("reset:A");
      return reset.promise;
    },
  };
  const b: PermissionsBackend = {
    list: async () => rows("denied"),
    write: async () => {
      calls.push("write:B");
      return rows("granted");
    },
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={a} host="http://host-a/sim" />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.resetPermissions());
  await act(async () => renderer.update(<Harness backend={b} host="http://host-b/sim" />));
  expect(client.permissionsPending.size).toBe(0);
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  expect(calls).toEqual(["reset:A", "write:B"]);
  await act(async () => renderer.update(<Harness backend={a} host="http://host-a/sim" />));
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () => client.setPermission("camera", "grant"));
  expect(calls).toEqual(["reset:A", "write:B"]);
  await act(async () => reset.resolve(rows("undetermined")));
  expect(client.permissionsPending.size).toBe(0);
});

test("background refresh skips duplicate reads while a write supplies its readback", async () => {
  const write = deferred();
  let lists = 0;
  const backend: PermissionsBackend = {
    list: async () => {
      if (++lists > 1) throw new Error("permission read unavailable");
      return rows("denied");
    },
    write: () => write.promise,
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => {
    client.refreshPermissions();
    client.refreshPermissions();
  });
  expect(lists).toBe(1);
  expect(client.permissionsError).toBeNull();
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () => write.resolve(rows("granted")));
  expect(client.permissions?.[0].state).toBe("granted");
  expect(client.permissionsPending.size).toBe(0);
  await act(async () => client.refreshPermissions());
  expect(lists).toBe(2);
  expect(client.permissionsError).toBe("permission read unavailable");
});

test("a recovery read waits for other active writes and starts when the last one finishes", async () => {
  const camera = deferred();
  const microphone = deferred();
  const both = (
    cameraState: AppPermission["state"],
    micState: AppPermission["state"],
  ): AppPermission[] => [
    ...rows(cameraState),
    { id: "microphone", label: "Microphone", state: micState },
  ];
  let lists = 0;
  const backend: PermissionsBackend = {
    list: async () => (++lists === 1 ? both("denied", "granted") : both("granted", "denied")),
    write: (_app, id) => (id === "camera" ? camera.promise : microphone.promise),
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  await act(async () => client.setPermission("microphone", "revoke"));
  await act(async () => camera.reject(new Error("camera reply lost")));
  expect(lists).toBe(1);
  expect([...client.permissionsPending]).toEqual(["camera", "microphone"]);
  await act(async () => microphone.resolve(both("granted", "denied")));
  expect(lists).toBe(2);
  expect(client.permissionsPending.size).toBe(0);
  expect(client.permissions?.[0].state).toBe("granted");
  expect(client.permissionsError).toBe("camera reply lost");
});

test("a cleared foreground app keeps the cached rows for its return", async () => {
  let lists = 0;
  const backend: PermissionsBackend = {
    list: async () => (++lists === 1 ? rows("granted") : rows("denied")),
    write: async () => [],
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} />);
  });
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0].state).toBe("granted");
  await act(async () => renderer.update(<Harness backend={backend} app={null} />));
  expect(client.permissions).toBeNull();
  await act(async () => renderer.update(<Harness backend={backend} />));
  expect(client.permissions?.[0].state).toBe("granted");
  expect(lists).toBe(1);
});

test("an inactive hook drops idle rows but keeps rows with pending writes", async () => {
  const write = deferred();
  const backend: PermissionsBackend = {
    list: async (app) => rows(app === "idle-app" ? "granted" : "denied"),
    write: () => write.promise,
    reset: async () => [],
  };
  await act(async () => {
    renderer = create(<Harness backend={backend} app="idle-app" />);
  });
  await act(async () => client.refreshPermissions());
  expect(client.permissions?.[0].state).toBe("granted");
  await act(async () => renderer.update(<Harness backend={backend} app="busy-app" />));
  await act(async () => client.refreshPermissions());
  await act(async () => client.setPermission("camera", "grant"));
  expect(client.permissionsPending.has("camera")).toBe(true);
  await act(async () =>
    renderer.update(<Harness backend={backend} app="busy-app" active={false} />),
  );
  expect(client.permissions).toBeNull();
  await act(async () => renderer.update(<Harness backend={backend} app="busy-app" />));
  expect(client.permissionsPending.has("camera")).toBe(true);
  expect(client.permissions?.[0].state).toBe("denied");
  await act(async () => renderer.update(<Harness backend={backend} app="idle-app" />));
  expect(client.permissions).toBeNull();
  await act(async () => write.resolve(rows("granted")));
});
