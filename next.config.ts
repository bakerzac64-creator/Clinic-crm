import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Self-contained server bundle for the Docker image (AWS ECS Fargate / App Runner, ap-southeast-2).
  output: 'standalone',
  poweredByHeader: false,
  serverExternalPackages: ['pg', 'ssh2', 'ssh2-sftp-client'],
  experimental: { serverActions: { bodySizeLimit: '20mb' } }, // CSV uploads
  async headers() {
    return [
      {
        // Everything except the website widget refuses to be framed.
        source: '/((?!w/).*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      {
        // The website widget is made to sit in an iframe on clinics' own sites.
        source: '/w/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: 'frame-ancestors *' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
