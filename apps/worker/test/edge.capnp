using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
 services = [(name="main",worker=(
  modules=[(name="test.mjs",esModule=embed "dist/test.mjs")],
  compatibilityDate="2026-05-15",compatibilityFlags=["nodejs_compat"],
  durableObjectNamespaces=[
    (className="SessionDO",uniqueKey="sessionTest",enableSql=true),
    (className="CodeLockDO",uniqueKey="lockTest",enableSql=true)
  ],
  durableObjectStorage=(localDisk="disk"),
  bindings=[
   (name="SESSION_DO",durableObjectNamespace=(className="SessionDO")),
   (name="CODE_LOCK_DO",durableObjectNamespace=(className="CodeLockDO")),
   (name="APP_ORIGIN",text="https://front.test"),
   (name="SESSION_IDLE_WARN_MS",text="500"),
   (name="SESSION_IDLE_KILL_MS",text="1200"),
   (name="RELAY_HOST_TOKEN",text="test-only"),
   (name="ADMIN_TOKEN",text="test-admin-only"),
   (name="RELAY_SESSION_CAP_BYTES",text="5368709120")
  ]
 )),(name="disk",disk=(path="dist/state",writable=true))]
);
