import { createBrowserRouter } from 'react-router'
import { RequireAuth } from '../auth/RequireAuth'
import { AppShell } from '../components/AppShell'
import { SignIn } from '../pages/SignIn'
import { Projects } from '../pages/Projects'
import { ProjectView } from '../pages/ProjectView'
import { ChatPage } from '../pages/ChatPage'
import { VideoWorkspace } from '../pages/VideoWorkspace'
import { DocumentPage } from '../pages/DocumentPage'
import { EditorSpike } from '../pages/EditorSpike'

export const router = createBrowserRouter([
  { path: '/signin', element: <SignIn /> },
  {
    element: <RequireAuth />,
    children: [
      // DEV-ONLY: transcript editor spike performance trial (see EditorSpike).
      ...(import.meta.env.DEV ? [{ path: 'dev/editor-spike', element: <EditorSpike /> }] : []),
      {
        element: <AppShell />,
        children: [
          { index: true, element: <Projects /> },
          { path: 'projects/:projectId', element: <ProjectView /> },
          { path: 'projects/:projectId/folders/:folderId', element: <ProjectView /> },
          { path: 'projects/:projectId/chat', element: <ChatPage /> },
          { path: 'projects/:projectId/chat/new', element: <ChatPage /> },
          { path: 'projects/:projectId/chat/:conversationId', element: <ChatPage /> },
          { path: 'videos/:videoId', element: <VideoWorkspace /> },
          {
            path: 'projects/:projectId/documents/:documentId',
            element: <DocumentPage />,
          },
        ],
      },
    ],
  },
])
