import { NextRequest, NextResponse } from "next/server";

const MAX_VERCEL_CDN_OBJECT_BYTES = 9_500_000;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path } = await params;
    if (
      !path ||
      path.length === 0 ||
      path.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("\\"))
    ) {
      return new NextResponse("Invalid path", { status: 400 });
    }

    const storagePath = path.map(encodeURIComponent).join("/");
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");

    if (!supabaseUrl) {
      return new NextResponse("Storage origin not configured", { status: 500 });
    }

    const targetUrl = `${supabaseUrl}/storage/v1/object/public/${storagePath}`;
    const upstream = await fetch(targetUrl);

    if (!upstream.ok) {
      return new NextResponse("Asset not found", { status: upstream.status });
    }

    const contentLengthHeader = upstream.headers.get("content-length");
    const contentLength = contentLengthHeader ? Number(contentLengthHeader) : 0;

    // Vercel Edge Network only caches responses up to 10 MB; avoid burning Origin Transfer on oversized files
    if (contentLength > MAX_VERCEL_CDN_OBJECT_BYTES) {
      return NextResponse.redirect(targetUrl, {
        status: 307,
        headers: {
          "Cache-Control": "public, max-age=3600, s-maxage=3600",
        },
      });
    }

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable",
      "CDN-Cache-Control": "public, max-age=31536000",
      "Vercel-CDN-Cache-Control": "public, max-age=31536000",
      "X-Content-Type-Options": "nosniff",
    };
    if (contentLengthHeader) {
      headers["Content-Length"] = contentLengthHeader;
    }

    return new NextResponse(upstream.body, {
      status: 200,
      headers,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Internal error";
    return new NextResponse(`Storage proxy error: ${message}`, { status: 500 });
  }
}
