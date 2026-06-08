/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // @authorityos/shared is consumed as raw TS from the workspace.
  transpilePackages: ["@authorityos/shared"],
};

export default nextConfig;
