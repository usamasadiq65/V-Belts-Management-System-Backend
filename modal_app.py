import subprocess

import modal

app = modal.App("vbelts-backend")
image = (
    modal.Image.from_registry("node:22-slim", add_python="3.11")
    .workdir("/app")
    .add_local_dir(
        ".",
        remote_path="/app",
        ignore=[".git", "node_modules", "dist", ".env", "*.sqlite", "*.db"],
        copy=True,
    )
    .run_commands(
        "DATABASE_URL=postgresql://build:build@localhost:5432/build?schema=public npm ci",
        "npm run build",
    )
)


@app.function(
    image=image,
    secrets=[modal.Secret.from_name("vbelts-backend")],
    env={"NODE_ENV": "production", "DATABASE_PROVIDER": "postgresql", "PORT": "8000"},
    min_containers=0,
    max_containers=1,
    scaledown_window=300,
)
@modal.web_server(port=8000, startup_timeout=120)
def serve():
    subprocess.Popen(["node", "dist/index.js"], cwd="/app")
