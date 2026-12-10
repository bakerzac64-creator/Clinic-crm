#!/usr/bin/env bash
# One-off: hosting for tendwise.com.au in the "Clinic CRM" AWS account.
# Private S3 bucket in Sydney, CloudFront in front (origin access control),
# a free ACM certificate, and Route 53 alias records for the apex and www.
# Run in AWS CloudShell. Safe to re-run: each step is skipped if done.
set -euo pipefail

DOMAIN=tendwise.com.au
ZONE_ID=Z08004533A25QVRVTNOPI
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
BUCKET=tendwise-site-$ACCOUNT
REGION=ap-southeast-2
CF_ZONE=Z2FDTNDATAQYW2  # CloudFront's fixed hosted zone id for alias records
CACHING_OPTIMIZED=658327ea-f89d-4fab-a63d-7e88639e58f6
SECURITY_HEADERS=67f7725c-6f97-4210-82d7-5512b31e9d03

echo "== Bucket $BUCKET"
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  aws s3api create-bucket --bucket "$BUCKET" --region $REGION \
    --create-bucket-configuration LocationConstraint=$REGION >/dev/null
fi
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

echo "== Certificate"
CERT=$(aws acm list-certificates --region us-east-1 \
  --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn | [0]" --output text)
if [ "$CERT" = "None" ] || [ -z "$CERT" ]; then
  CERT=$(aws acm request-certificate --region us-east-1 --domain-name $DOMAIN \
    --subject-alternative-names www.$DOMAIN --validation-method DNS --query CertificateArn --output text)
  sleep 10
fi
echo "$CERT"
aws acm describe-certificate --region us-east-1 --certificate-arn "$CERT" \
  --query 'Certificate.DomainValidationOptions[].ResourceRecord' --output json > /tmp/val.json
python3 - "$ZONE_ID" <<'PY' > /tmp/val-change.json
import json, sys
recs = {r['Name']: r for r in json.load(open('/tmp/val.json')) if r}
print(json.dumps({"Changes": [{"Action": "UPSERT", "ResourceRecordSet": {
  "Name": r['Name'], "Type": r['Type'], "TTL": 300, "ResourceRecords": [{"Value": r['Value']}]}} for r in recs.values()]}))
PY
aws route53 change-resource-record-sets --hosted-zone-id $ZONE_ID --change-batch file:///tmp/val-change.json >/dev/null
echo "Waiting for the certificate to be issued (usually 1-5 minutes)..."
aws acm wait certificate-validated --region us-east-1 --certificate-arn "$CERT"

echo "== Origin access control"
OAC=$(aws cloudfront list-origin-access-controls \
  --query "OriginAccessControlList.Items[?Name=='$BUCKET'].Id | [0]" --output text)
if [ "$OAC" = "None" ] || [ -z "$OAC" ]; then
  OAC=$(aws cloudfront create-origin-access-control --origin-access-control-config \
    "Name=$BUCKET,SigningProtocol=sigv4,SigningBehavior=always,OriginAccessControlOriginType=s3" \
    --query OriginAccessControl.Id --output text)
fi

echo "== CloudFront distribution"
DIST=$(aws cloudfront list-distributions \
  --query "DistributionList.Items[?Aliases.Items && contains(Aliases.Items, '$DOMAIN')].Id | [0]" --output text)
if [ "$DIST" = "None" ] || [ -z "$DIST" ]; then
  cat > /tmp/dist.json <<JSON
{
  "CallerReference": "tendwise-site-$(date +%s)",
  "Comment": "tendwise.com.au marketing site",
  "Enabled": true,
  "Aliases": {"Quantity": 2, "Items": ["$DOMAIN", "www.$DOMAIN"]},
  "DefaultRootObject": "index.html",
  "Origins": {"Quantity": 1, "Items": [{
    "Id": "s3-site",
    "DomainName": "$BUCKET.s3.$REGION.amazonaws.com",
    "OriginAccessControlId": "$OAC",
    "S3OriginConfig": {"OriginAccessIdentity": ""}
  }]},
  "DefaultCacheBehavior": {
    "TargetOriginId": "s3-site",
    "ViewerProtocolPolicy": "redirect-to-https",
    "Compress": true,
    "CachePolicyId": "$CACHING_OPTIMIZED",
    "ResponseHeadersPolicyId": "$SECURITY_HEADERS",
    "AllowedMethods": {"Quantity": 2, "Items": ["GET", "HEAD"]}
  },
  "CustomErrorResponses": {"Quantity": 2, "Items": [
    {"ErrorCode": 403, "ResponsePagePath": "/404.html", "ResponseCode": "404", "ErrorCachingMinTTL": 60},
    {"ErrorCode": 404, "ResponsePagePath": "/404.html", "ResponseCode": "404", "ErrorCachingMinTTL": 60}
  ]},
  "ViewerCertificate": {"ACMCertificateArn": "$CERT", "SSLSupportMethod": "sni-only", "MinimumProtocolVersion": "TLSv1.2_2021"},
  "HttpVersion": "http2and3",
  "IsIPV6Enabled": true,
  "PriceClass": "PriceClass_All"
}
JSON
  DIST=$(aws cloudfront create-distribution --distribution-config file:///tmp/dist.json --query Distribution.Id --output text)
fi
CF_DOMAIN=$(aws cloudfront get-distribution --id "$DIST" --query Distribution.DomainName --output text)
echo "$DIST $CF_DOMAIN"

echo "== Bucket policy (only this distribution can read)"
cat > /tmp/policy.json <<JSON
{"Version": "2012-10-17", "Statement": [{
  "Sid": "CloudFrontRead", "Effect": "Allow",
  "Principal": {"Service": "cloudfront.amazonaws.com"},
  "Action": "s3:GetObject", "Resource": "arn:aws:s3:::$BUCKET/*",
  "Condition": {"StringEquals": {"AWS:SourceArn": "arn:aws:cloudfront::$ACCOUNT:distribution/$DIST"}}
}]}
JSON
aws s3api put-bucket-policy --bucket "$BUCKET" --policy file:///tmp/policy.json

echo "== DNS: $DOMAIN and www -> CloudFront"
python3 - "$CF_DOMAIN" "$CF_ZONE" "$DOMAIN" <<'PY' > /tmp/alias.json
import json, sys
cf, zone, d = sys.argv[1:]
print(json.dumps({"Changes": [{"Action": "UPSERT", "ResourceRecordSet": {"Name": n, "Type": t,
  "AliasTarget": {"HostedZoneId": zone, "DNSName": cf, "EvaluateTargetHealth": False}}}
  for n in (d, "www." + d) for t in ("A", "AAAA")]}))
PY
aws route53 change-resource-record-sets --hosted-zone-id $ZONE_ID --change-batch file:///tmp/alias.json >/dev/null

echo "Done. Bucket=$BUCKET Distribution=$DIST"
