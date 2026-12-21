interface Env {
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_SLUG?: string;
}

export const onRequestGet = async (context: { env: Env }): Promise<Response> => {
  const configured = Boolean(
    context.env.GITHUB_APP_CLIENT_ID?.trim() && context.env.GITHUB_APP_CLIENT_SECRET?.trim()
  );
  return new Response(
    JSON.stringify({
      configured,
      appSlug: (context.env.GITHUB_APP_SLUG || 'spacepipe-studio').trim(),
      provider: 'github-app',
      ownerOrg: 'SpacePipe',
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }
  );
};
