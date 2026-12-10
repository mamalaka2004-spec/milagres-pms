import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow external images: Supabase Storage (uploaded photos) + Airbnb CDN (in case we ever proxy raw)
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.supabase.co",
        pathname: "/storage/v1/object/public/**",
      },
      {
        protocol: "https",
        hostname: "*.r2.dev",
      },
      {
        protocol: "https",
        hostname: "a0.muscache.com",
        pathname: "/im/pictures/**",
      },
    ],
  },
  // Conector MCP: o HTML do painel visual é lido em tempo de execução.
  outputFileTracingIncludes: {
    "/api/mcp": ["./src/lib/mcp/ui/**/*"],
    "/api/mcp/preview": ["./src/lib/mcp/ui/**/*"],
    "/ia/preview": ["./src/lib/mcp/ui/**/*"],
  },
  // Conector MCP: metadados OAuth nos caminhos padrão (RFC 8414 / RFC 9728).
  async rewrites() {
    return [
      { source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/metadata" },
      { source: "/.well-known/oauth-authorization-server/:path*", destination: "/api/oauth/metadata" },
      { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/protected-resource" },
      { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth/protected-resource" },
    ];
  },
  // Don't fail builds on lint warnings; CI/Vercel can lint separately if desired.
  eslint: {
    ignoreDuringBuilds: false,
  },
};

export default nextConfig;
