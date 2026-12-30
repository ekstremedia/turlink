# Shared by make update-web and bin/deploy.sh. The checkout is mounted into the
# app container, so the old and new servers can both see a build in progress.
begin_rebuild() {
	mkdir -p storage/app/rebuilding
	rebuild_job=$(mktemp storage/app/rebuilding/job.XXXXXXXX)
}

# A second command can still be building in this checkout. Remove only our marker.
finish_rebuild() {
	rm -f "$rebuild_job"
	rmdir storage/app/rebuilding 2>/dev/null || true
}

# APP_PORT is the host port, which can differ from the one inside the container.
docker_health_url() {
	local port
	port=$(read_env APP_PORT)
	printf 'http://127.0.0.1:%s/up' "${port:-8140}"
}

# /up remains available to the deploy even while visitors see the waiting page.
health_check() {
	local tries=0
	until curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; do
		tries=$((tries + 1))
		if [ "$tries" -ge 30 ]; then
			echo "no 200 from $HEALTH_URL after 30s"
			return 1
		fi
		sleep 1
	done
	echo "$HEALTH_URL answered 200"
}
