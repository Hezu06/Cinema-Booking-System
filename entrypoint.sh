#!/bin/bash

set -eu

echo "🚀 Starting Cinema Booking System..."

# ===== DATABASE MIGRATION =====
echo "📊 Running Prisma migrations..."
./node_modules/.bin/prisma migrate deploy || {
	status=$?
	echo "Prisma migration failed (exit ${status}). Application startup aborted." >&2
	exit "$status"
}

# ===== START APPLICATION =====
echo "✅ Starting Node.js application..."
exec node dist/src/server.js
