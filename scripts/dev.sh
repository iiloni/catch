#!/usr/bin/env bash
# Runs this worktree's isolated development stack. See WORKTREES.md.
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
command=${1:-help}
[[ $# -eq 0 ]] || shift
[[ $command != e2e-production ]] || export CATCH_STACK=production

# `production` is a disposable stack with a production build, for browser tests alone
# (docker-compose.e2e.yml). Everything else is about the development stack.
stack=${CATCH_STACK:-development}
case "$stack/$command" in
    development/*) ;;
    production/up|production/down|production/e2e|production/e2e-production) ;;
    production/logs|production/logs-once|production/ps|production/url|production/config) ;;
    production/exec|production/psql) ;;
    *) echo "CATCH_STACK=$stack has no command $command." >&2; exit 2 ;;
esac
# shellcheck source=scripts/turn-queue.sh
source "$repo_root/scripts/turn-queue.sh"
# shellcheck source=scripts/worktree-processes.sh
source "$repo_root/scripts/worktree-processes.sh"
# shellcheck source=scripts/android-device.sh
source "$repo_root/scripts/android-device.sh"
# shellcheck source=scripts/memory-limit.sh
source "$repo_root/scripts/memory-limit.sh"
env_file=${CATCH_WORKTREE_ENV:-"$repo_root/.env.worktree"}
export CATCH_UID=${CATCH_UID:-$(id -u)}
export CATCH_GID=${CATCH_GID:-$(id -g)}

if [[ ! -f "$env_file" ]]; then
    "$repo_root/scripts/worktree.sh" init
fi

# The primary checkout's .env holds optional shared settings (API keys and the
# like). Each worktree's generated values take precedence over it.
primary=$(git -C "$repo_root" worktree list --porcelain | sed -n 's/^worktree //p' | head -n 1)
export CATCH_PRIMARY_ENV=${CATCH_PRIMARY_ENV:-"$primary/.env"}
export CATCH_ENV_FILE=$env_file

compose=(
    docker compose
    --project-directory "$repo_root"
    --env-file "$env_file"
    -f "$repo_root/docker-compose.yml"
    -f "$repo_root/docker-compose.dev.yml"
)

# Worktree ports are allocated below 28000 (scripts/worktree.sh), so the site's port is the
# stack's, moved clear of that range.
SITE_PORT_OFFSET=4000

development=("${compose[@]}")
# The production stack's settings and certificate, made by start_production.
e2e_dir=$repo_root/.e2e
if [[ $stack == production ]]; then
    worktree_env=$env_file
    env_file=$e2e_dir/env
    compose=(
        docker compose
        --project-directory "$repo_root"
        --env-file "$env_file"
        -f "$repo_root/docker-compose.yml"
        -f "$repo_root/docker-compose.e2e.yml"
    )
fi

env_value() {
    awk -F= -v key="$1" '$1 == key {sub(/^[^=]*=/, ""); print; exit}' "$env_file"
}

app_url() {
    if [[ $stack == production ]]; then
        echo "https://localhost:$(env_value CATCH_PORT)"
        return
    fi
    echo "http://$(env_value CATCH_PUBLIC_HOST):$(env_value CATCH_PORT)"
}

show_url() {
    echo "Catch: $(app_url)"
    [[ $stack == development ]] || return 0
    echo "  also http://localhost:$(env_value CATCH_PORT)"
}

confirm() {
    local answer
    read -r -p "$1 [y/N] " answer
    [[ "$answer" == "y" || "$answer" == "Y" ]]
}

has_yes_flag() {
    local argument
    for argument in "$@"; do
        [[ "$argument" == "-y" || "$argument" == "--yes" ]] && return 0
    done
    return 1
}

# Named volumes start out root-owned; hand them to the host user, then install
# as that user so nothing in the bind-mounted checkout ends up owned by root.
install_dependencies() {
    docker volume create catch-pnpm-store >/dev/null
    "${compose[@]}" run --rm --no-deps -u root app sh -c '
        chown "$1:$2" /workspace/node_modules /workspace/apps/*/node_modules \
            /workspace/packages/*/node_modules /pnpm-store /pnpm-cache /data/attachments \
            /data/backups
    ' sh "$CATCH_UID" "$CATCH_GID"
    "${compose[@]}" run --rm --no-deps app pnpm install --frozen-lockfile
}

# Docker creates missing volume mount points inside the bind mount as root,
# which would block a host `pnpm install`. Create them as the host user first.
ensure_mount_points() {
    local dir
    for dir in "$repo_root" "$repo_root"/apps/* "$repo_root"/packages/*; do
        [[ -f "$dir/package.json" ]] && mkdir -p "$dir/node_modules"
    done
    return 0
}

fix_permissions() {
    "${compose[@]}" run --rm --no-deps -u root -v "$repo_root:/cleanup" app sh -c '
        find /cleanup -path /cleanup/.git -prune -o ! -user "$1" -exec chown "$1:$2" {} +
    ' sh "$CATCH_UID" "$CATCH_GID"
}

# 8080 to 11999: below the ports of all apps' worktrees (from 12080). Throw's own test stacks are
# above them. Chrome refuses to open 10080 (kRestrictedPorts in Chromium's net/base/port_util.cc),
# and other services on the machine can have a port in between.
choose_production_port() {
    local port tries
    port=$(($(env_file=$worktree_env env_value CATCH_PORT) - 16000))
    for ((tries = 0; tries < 3920; tries++)); do
        ((port >= 8080 && port < 12000)) || port=8080
        if ((port != 10080)) && ! ss -H -ltn "sport = :$port" | grep -q .; then
            echo "$port"
            return
        fi
        port=$((port + 1))
    done
    echo "Could not find a free port for the production stack." >&2
    return 1
}

# Starts the production stack. It builds the image first, unless CATCH_E2E_IMAGE names one that is
# there, as in CI.
start_production() {
    local project port database
    project=$(env_file=$worktree_env env_value COMPOSE_PROJECT_NAME)
    # A stack that is up already keeps its port.
    port=$([[ ! -f $env_file ]] || env_value CATCH_PORT)
    [[ -n $port ]] || port=$(choose_production_port)
    (
        umask 077
        mkdir -p "$e2e_dir"
        cat >"$env_file" <<ENV
COMPOSE_PROJECT_NAME=${project}_e2e
CATCH_PORT=$port
CATCH_E2E_IMAGE=${CATCH_E2E_IMAGE:-$project:e2e}
BETTER_AUTH_SECRET=$(env_file=$worktree_env env_value BETTER_AUTH_SECRET)
ENV
        # A stack that is up already goes on with the certificate it started with.
        [[ ! -f $e2e_dir/cert.pem ]] || exit 0
        log=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 \
            -subj /CN=localhost -addext 'subjectAltName=DNS:localhost' \
            -keyout "$e2e_dir/key.pem" -out "$e2e_dir/cert.pem" 2>&1) || {
            printf 'Could not make a certificate with openssl:\n%s\n' "$log" >&2
            rm -f "$e2e_dir/cert.pem"
            exit 1
        }
    )
    [[ -n ${CATCH_E2E_IMAGE:-} ]] || "${compose[@]}" build app
    "${compose[@]}" up -d --no-build --wait --wait-timeout 180 --remove-orphans
    # The image has no seed script, so it runs from the checkout.
    [[ -x "$repo_root/apps/server/node_modules/.bin/tsx" ]] ||
        pnpm --dir "$repo_root" install --frozen-lockfile
    database=$("${compose[@]}" port postgres 5432)
    DATABASE_URL="postgres://catch:catch@$database/catch" ELECTRIC_URL=http://localhost \
        BETTER_AUTH_SECRET=$(env_value BETTER_AUTH_SECRET) BETTER_AUTH_URL=$(app_url) \
        REGISTRATION=open ATTACHMENTS_DIR="$e2e_dir/attachments" CATCH_SEED_PROFILE=demo \
        pnpm --dir "$repo_root/apps/server" exec tsx src/db/seed.ts
    show_url
}

# Removes all of it, with its data and the image it built.
stop_production() {
    [[ -f $env_file ]] || return 0
    "${compose[@]}" down -v --remove-orphans
    [[ -n ${CATCH_E2E_IMAGE:-} ]] || docker image rm -f "$(env_value CATCH_E2E_IMAGE)" >/dev/null
    rm -rf "$e2e_dir"
}

# "off" repeats a test at full speed, over the --trace that scripts/chosen-e2e.ts asks for. A trace
# slows the page, which can hide a flaky test.
trace=()
[[ ${E2E_TRACE:-on} == on ]] || trace=("--trace=$E2E_TRACE")

run_production_e2e() {
    local development_url='' status
    [[ -f $env_file ]] || {
        echo "No production stack is up. Use './scripts/dev.sh e2e-production', which starts one." >&2
        return 2
    }
    # In CI both stacks can be up, and then this also runs the tests that need the other one.
    if [[ -n ${GITHUB_ACTIONS:-} && -n $("${development[@]}" ps -q --status running app) ]]; then
        development_url=http://localhost:$(env_file=$worktree_env env_value CATCH_PORT)
    fi
    E2E_BASE_URL=$(app_url) E2E_DEVELOPMENT_URL=$development_url \
        NODE_EXTRA_CA_CERTS="$e2e_dir/cert.pem" \
        run_with_memory_limit "$e2e_memory" \
        pnpm --dir "$repo_root" exec playwright test "$@" "${trace[@]}" || {
        status=$?
        explain_app_memory 0
        return "$status"
    }
}

ensure_mount_points

case "$command" in
    up)
        if [[ $stack == production ]]; then
            start_production
            exit
        fi
        "${compose[@]}" build app
        if [[ -n "$(find "$repo_root" -path "$repo_root/.git" -prune -o ! -user "$CATCH_UID" -print -quit)" ]]; then
            fix_permissions
        fi
        install_dependencies
        "${compose[@]}" up -d --wait --remove-orphans "$@"
        show_url
        ;;
    install)
        install_dependencies
        ;;
    down)
        if [[ $stack == production ]]; then
            stop_production
            exit
        fi
        cleanup_status=0
        stop_worktree_processes "$repo_root" || cleanup_status=$?
        "${compose[@]}" down --remove-orphans "$@"
        exit "$cleanup_status"
        ;;
    restart)
        "${compose[@]}" restart "$@"
        ;;
    logs)
        "${compose[@]}" logs -f "$@"
        ;;
    logs-once)
        "${compose[@]}" logs "$@"
        ;;
    ps)
        "${compose[@]}" ps "$@"
        ;;
    url)
        show_url
        ;;
    config)
        "${compose[@]}" config "$@"
        ;;
    migrate)
        "${compose[@]}" exec -T app pnpm db:migrate
        ;;
    generate)
        # drizzle-kit asks whether a change is a rename, which needs a terminal.
        tty=(-T)
        [[ -t 0 && -t 1 ]] && tty=()
        "${compose[@]}" exec "${tty[@]}" app pnpm db:generate "$@"
        ;;
    seed)
        "${compose[@]}" exec -T -e "CATCH_SEED_PROFILE=${1:-demo}" app pnpm db:seed
        ;;
    check)
        wait_for_turn check
        run_in_app app pnpm check
        ;;
    test)
        wait_for_turn test
        if [[ ${1:-} == --integration ]]; then
            shift
            # These suites skip on a bare runner. Missing tools in the stack must fail CI.
            run_in_app app sh -ec '
                test -n "$DATABASE_URL"
                pg_dump --version
                ffmpeg -version >/dev/null
                exec pnpm --filter @catch/server test .integration.test.ts "$@"
            ' sh "$@"
        else
            run_in_app app pnpm test "$@"
        fi
        ;;
    build)
        wait_for_turn build
        run_in_app -e "CATCH_CHANNEL=${1:-dev}" app pnpm build
        ;;
    e2e)
        # Playwright runs on the host (it needs a browser) against this stack.
        wait_for_turn e2e
        if [[ $stack == production ]]; then
            run_production_e2e "$@"
            exit
        fi
        # HMR timestamps give direct imports in tests a second copy of module state.
        # Start with a fresh Vite process and wait for the API before signing up users.
        "${compose[@]}" up -d --no-deps --wait --force-recreate app
        development_url=http://localhost:$(env_value CATCH_PORT)
        # In CI the tests that need this stack also have projects of their own (playwright.config.ts).
        E2E_BASE_URL=$development_url \
            E2E_DEVELOPMENT_URL=${GITHUB_ACTIONS:+$development_url} \
            run_with_memory_limit "$e2e_memory" \
            pnpm --dir "$repo_root" exec playwright test "$@" "${trace[@]}" || {
            status=$?
            # The container is new, so whatever its limit ended was in this run.
            explain_app_memory 0
            exit "$status"
        }
        ;;
    e2e-production)
        # One turn for all of it. The development stack is not needed, and can be down.
        wait_for_turn e2e
        trap stop_production EXIT
        # What a run that was killed left behind.
        stop_production
        start_production
        run_production_e2e "$@"
        ;;
    android)
        # Runs on the host (adb, JDK, SDK). Both modes install the separate Catch Dev app.
        static=false
        usb=false
        target=''
        extra_args=()
        while (($#)); do
            case "$1" in
                --static) static=true ;;
                --usb) usb=true ;;
                --target | --target=*)
                    if [[ $1 == --target ]]; then
                        target=${2:-}
                        [[ $# -eq 1 ]] || shift
                    else
                        target=${1#*=}
                    fi
                    [[ -n $target ]] || { echo "--target needs a serial, model or device name." >&2; exit 2; }
                    ;;
                *) extra_args+=("$1") ;;
            esac
            shift
        done
        android_select_device "$target"
        record_android_session "$repo_root"
        "$repo_root/scripts/dev.sh" up
        port=$(env_value CATCH_PORT)
        host=$(env_value CATCH_PUBLIC_HOST)
        forward=()
        if $usb; then
            # Reach the dev server through adb instead of Tailscale.
            host=localhost
            forward=(--forwardPorts "$port:$port")
        fi
        # The directory alone says nothing: Docker creates an empty one on the host for each
        # node_modules volume it mounts.
        [[ -x "$repo_root/apps/web/node_modules/.bin/cap" ]] || pnpm --dir "$repo_root" install
        # Always the dev app, whatever the caller's environment says: a debug-signed build under
        # a released id makes the installer uninstall that app, along with its unsynced notes.
        export CATCH_CHANNEL=dev
        if $static; then
            # Always rebuild: the bundled app cannot pick up later source changes.
            export CATCH_DEV_SERVER_URL="http://$host:$port"
            pnpm --dir "$repo_root/apps/web" build
            echo "Installing bundled Catch Dev without live reload, using $CATCH_DEV_SERVER_URL for the API."
            pnpm --dir "$repo_root/apps/web" exec cap sync android
            # The task comes last: in `clean assembleDevDebug`, clean must not delete the new APK.
            (cd "$repo_root/apps/web/android" &&
                run_with_memory_limit "$android_memory" ./gradlew "${extra_args[@]}" assembleDevDebug)
            ! $usb || android_forward_port "$port"
            android_install "$repo_root/apps/web/android/app/build/outputs/apk/dev/debug/app-dev-debug.apk"
            android_launch
        else
            unset CATCH_DEV_SERVER_URL
            # Live reload ignores the copied assets, so any web build will do.
            [[ -f "$repo_root/apps/web/dist/index.html" ]] || pnpm --dir "$repo_root/apps/web" build
            echo "Live reload from http://$host:$port. Keep this running; Ctrl+C restores the Capacitor config."
            cap_target=$(android_cap_target)
            run_with_memory_limit "$android_memory" \
                pnpm --dir "$repo_root/apps/web" exec cap run android \
                --live-reload --host "$host" --port "$port" "${forward[@]}" "${extra_args[@]}" \
                --target "$cap_target" --flavor dev
        fi
        ;;
    site)
        # The public site (apps/site, ADR 0020) runs on demand, in a container of its own,
        # so a stack that is not working on it does not carry a second dev server.
        site_port=$(($(env_value CATCH_PORT) + SITE_PORT_OFFSET))
        echo "Site: http://$(env_value CATCH_PUBLIC_HOST):$site_port"
        echo "  also http://localhost:$site_port"
        "${compose[@]}" run --rm --no-deps \
            -p "$(env_value CATCH_DEV_BIND_ADDRESS | grep . || echo 127.0.0.1):$site_port:3000" \
            -e "SITE_DEV_ORIGINS=$(env_value CATCH_PUBLIC_HOST),**.ts.net" \
            app pnpm --filter @catch/site dev --hostname 0.0.0.0 "$@"
        ;;
    screenshots)
        # Like e2e, the browser runs on the host against this stack.
        [[ -x "$repo_root/node_modules/.bin/playwright" ]] || pnpm --dir "$repo_root" install
        E2E_BASE_URL="http://localhost:$(env_value CATCH_PORT)" \
            pnpm --dir "$repo_root/apps/site" screenshots "$@"
        ;;
    shell)
        "${compose[@]}" exec app bash
        ;;
    backup)
        # The server's backup CLI, against this worktree's database and backups volume.
        "${compose[@]}" exec -T app pnpm --silent --filter @catch/server backup "$@"
        ;;
    psql)
        "${compose[@]}" exec postgres psql -U catch -d catch "$@"
        ;;
    fix-permissions)
        # Git cannot remove a worktree containing files the host user does not own.
        fix_permissions
        ;;
    reset|destroy)
        what="Docker volumes"
        [[ "$command" == "destroy" ]] && what="Docker volumes and built images"
        if ! has_yes_flag "$@" && ! confirm "Delete all $what for $(env_value COMPOSE_PROJECT_NAME)?"; then
            echo "Cancelled."
            exit 1
        fi
        if [[ "$command" == "reset" ]]; then
            # Keep the built image so the restart does not rebuild it.
            "${compose[@]}" down -v --remove-orphans
            "$0" up
        else
            cleanup_status=0
            stop_worktree_processes "$repo_root" || cleanup_status=$?
            # What an e2e-production that was killed left behind.
            [[ ! -d $e2e_dir ]] || CATCH_STACK=production "$0" down || cleanup_status=$?
            # `--rmi local` removes only the images Compose built (those without an `image:`
            # tag, i.e. this project's app image), not pulled ones such as postgres or electric.
            "${compose[@]}" down -v --remove-orphans --rmi local
            exit "$cleanup_status"
        fi
        ;;
    help|-h|--help)
        cat <<'USAGE'
Usage: ./scripts/dev.sh <command>

  up                  Build, install dependencies and start this worktree's stack
  down                Stop the stack and lingering host processes, keeping its database
  restart [service]   Restart all services or one (app, postgres, electric)
  logs [service]      Follow logs
  logs-once [service] Print current logs without following
  ps                  Show this worktree's containers
  url                 Print this worktree's URL
  config              Render the effective Compose configuration
  install             Reinstall dependencies after lockfile changes
  migrate             Apply committed migrations
  generate            Generate a migration from the Drizzle schema
  seed [demo|basic]   Re-run idempotent seeding
  check               Lint, typecheck, unit tests and build (in the container)
  test [args]         Unit tests (in the container)
  test --integration  Server tests requiring Postgres or FFmpeg
  build [channel]     Build all packages (in the container; dev by default, or stable, preview)
  e2e [args]          Playwright tests from the host (2 or 4 workers; override with E2E_WORKERS)
  e2e-production [args]
                      The same against a production build, as in CI, on a stack of its own that is
                      removed afterwards. Leaves out the tests tagged @development
  android [--static] [--usb] [--target <device>]
                      Start the stack and install Catch Dev on a connected Android device
                      --target: a serial, the start of one, or part of the model or device
                      name (or set ANDROID_SERIAL). Without it, a terminal gets the only
                      physical device or is asked; an agent or a script must name one
                      --static: fresh bundled APK without live reload, sending only what changed
                      since the last install; API uses this dev stack
                      --usb: reach the dev server via adb instead of Tailscale (either mode)
                      Other options pass to cap run, or to Gradle with --static
  site                Run the public site (apps/site) with hot reload and print its URL
  screenshots         Recapture the site's app screenshots from this stack (on the host)
  shell               Open a shell in the app container
  backup <command>    Server backups: create, list, inspect, restore, ... (backup help)
  psql [args]         Open psql against this worktree's database
  fix-permissions     Return ownership of generated files to the host user
  reset [-y]          Delete this worktree's volumes and start fresh
  destroy [-y]        Stop the stack and host processes, and delete volumes and built images

check, test, build and e2e run one at a time per worktree, then queue in arrival order for
a host-wide pool of test slots shared with the companion repos ($DEV_TURN_DIR, default
$XDG_RUNTIME_DIR/dev-turn-slots-<uid>). The pool has one slot, or a quarter of the logical
CPUs up to four on hosts with at least 12 logical CPUs and 24 GiB RAM. Set DEV_TEST_SLOTS
(or CATCH_TEST_SLOTS, which wins) to override; use the same value in every repo.

They also wait for free memory first (DEV_RUN_MEMORY_MB overrides how much, 0 for none).
check, test, build, e2e and the native part of android each have a memory limit: see
scripts/memory-limit.sh.
USAGE
        ;;
    *)
        echo "Unknown command: $command" >&2
        echo "Run ./scripts/dev.sh help for available commands." >&2
        exit 2
        ;;
esac
