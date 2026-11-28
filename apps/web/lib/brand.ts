// Product identity is configuration, not code. Change these through environment variables
// (NEXT_PUBLIC_*) at build time to rebrand without touching components.
export const brand = {
  productName: process.env.NEXT_PUBLIC_PRODUCT_NAME ?? "Identity and Access Management",
  shortName: process.env.NEXT_PUBLIC_PRODUCT_SHORT_NAME ?? "Identity Control",
  tagline:
    process.env.NEXT_PUBLIC_PRODUCT_TAGLINE ??
    "One identity. Controlled access. Complete visibility.",
  poweredByName: process.env.NEXT_PUBLIC_POWERED_BY_NAME ?? "GraceGate Technologies",
  poweredByLogo: process.env.NEXT_PUBLIC_POWERED_BY_LOGO ?? "/brand/gracegate-technologies-logo.jpg",
};
