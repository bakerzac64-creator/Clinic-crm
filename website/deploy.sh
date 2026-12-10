#!/usr/bin/env bash
# Builds the site and uploads it to the tendwise.com.au bucket, then clears
# CloudFront's cache. Run from the repo root in AWS CloudShell:
#   bash website/deploy.sh
set -euo pipefail
cd "$(dirname "$0")"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=tendwise-site-$ACCOUNT
node build.mjs
# HTML is re-checked often so edits show quickly; other files cache for a day.
aws s3 sync dist "s3://$BUCKET" --delete --exclude "*.html" --cache-control "public, max-age=86400"
aws s3 sync dist "s3://$BUCKET" --delete --exclude "*" --include "*.html" --cache-control "public, max-age=300" --content-type "text/html; charset=utf-8"
DIST=$(aws cloudfront list-distributions \
  --query "DistributionList.Items[?Aliases.Items && contains(Aliases.Items, 'tendwise.com.au')].Id | [0]" --output text)
aws cloudfront create-invalidation --distribution-id "$DIST" --paths "/*" --query Invalidation.Id --output text
echo "Deployed to https://tendwise.com.au"
